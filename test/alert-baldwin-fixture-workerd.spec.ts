import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import type { Env } from "../src/types";
import { runAlertBaldwinStagingFixture } from "../src/local/alertBaldwinStagingFixtureRunner";

// Use only the already lock-pinned Wrangler dependencies. No CLI, account,
// real Worker configuration, credentials, remote bindings or deploy operations.
const require = createRequire(import.meta.url);
const fixturePath = fileURLToPath(new URL("./fixtures/alert-baldwin-fixture-worker.ts", import.meta.url));
const apiRoot = fileURLToPath(new URL("../", import.meta.url));
const fixtureUrl = "http://127.0.0.1/__fixture/alertbaldwin";
const goldenFixtureHash = "407aa11499c4d6b262629f490f35f0475f5fd9cec0e06a09840fad1bbcf67987";
const allowedImports = [
  "src/config/stagingIsolation.ts",
  "src/local/alertBaldwinStagingFixtureRunner.ts",
  "src/services/alertBaldwin/auth.ts",
  "src/services/alertBaldwin/compare.ts",
  "src/services/alertBaldwin/ingest.ts",
  "src/services/alertBaldwin/parser.ts",
  "src/services/alertBaldwin/state.ts",
  "test/fixtures/alert-baldwin-fixture-worker.ts",
].sort();

test("actual isolated local workerd executes only fixed authenticated synthetic requests", async () => {
  // The nested esbuild and Miniflare packages are Wrangler dependencies, not
  // newly introduced dev-dependency versions.
  const wranglerRequire = createRequire(require.resolve("wrangler/package.json"));
  const { build } = wranglerRequire("esbuild") as typeof import("esbuild");
  const { Miniflare, convertV4MiniflareOptions } = wranglerRequire("miniflare") as typeof import("miniflare");
  const bundled = await build({
    absWorkingDir: apiRoot,
    entryPoints: [fixturePath],
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2024",
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  assert.equal(bundled.outputFiles.length, 1);
  // Enforce the dependency boundary before executing the bundle. An unexpected
  // runtime import, including production auth, provider, cache or mail, fails.
  assert.deepEqual(Object.keys(bundled.metafile.inputs).sort(), allowedImports);
  assert.equal(
    Object.values(bundled.metafile.outputs).flatMap((output) => output.imports).length,
    0,
  );

  const token = randomBytes(32).toString("hex");
  const vars = {
    APP_ENVIRONMENT: "staging",
    VERIFICATION_ALERT_ENVIRONMENT: "staging",
    HISTORICAL_DATA_ENVIRONMENT: "staging",
    STAGING_SYNTHETIC_FIXTURES_ENABLED: "true",
    STAGING_LIVE_PROVIDER_FETCH_ENABLED: "false",
    STAGING_EXTERNAL_EMAIL_ENABLED: "false",
    ALERT_BALDWIN_FIXTURE_TEST_TOKEN: token,
  };
  const baseline = await runAlertBaldwinStagingFixture(vars as unknown as Env);
  const headers = { Authorization: "Bearer " + token };
  const script = bundled.outputFiles[0].text;
  const blockMarker = "synthetic-outbound-blocked";
  async function withRuntime(
    bindings: Record<string, string>,
    fn: (runtime: InstanceType<typeof Miniflare>) => Promise<void>,
    runtimeScript = script,
    expectedOutboundAttempts = 0,
  ) {
    // Miniflare v5 removed fetchMock and uses a strict workers/config/dev
    // schema. Its lock-pinned tag exports this maintained v4-to-v5 converter
    // which explicitly maps inline modules, text bindings and the local
    // outbound deny callback. No deployment or remote configuration is read.
    let outboundAttempts = 0;
    const denyOutbound = () => {
      outboundAttempts++;
      return new Response(blockMarker, { status: 503 });
    };
    const workerName = "abf-local-fixture";
    const v4Options = {
      host: "127.0.0.1",
      port: 0,
      name: workerName,
      modules: true,
      script: runtimeScript,
      compatibilityDate: "2026-06-27",
      bindings,
      outboundService: denyOutbound,
      unsafeRegisterWorker: false,
    };
    assert.equal(typeof convertV4MiniflareOptions, "function", "expected lock-pinned Miniflare v5 converter");
    const options = convertV4MiniflareOptions(v4Options);
    assert.equal(options.host, "127.0.0.1");
    assert.equal(options.port, 0);
    assert.equal(options.workers.length, 1);
    const worker = options.workers[0];
    assert.equal(worker.config.name, workerName);
    assert.equal(worker.config.compatibilityDate, v4Options.compatibilityDate);
    assert.equal(worker.dev?.unsafeRegisterWorker, false);
    assert.equal(worker.dev?.remoteProxyConnectionString, undefined);
    assert.equal(worker.dev?.outboundService?.type, "fetcher");
    assert.ok(worker.dev?.outboundService?.type === "fetcher" && worker.dev.outboundService.handler === denyOutbound);
    assert.ok(!worker.config.triggers?.length);
    assert.ok(!worker.config.assets);
    assert.ok(!worker.config.tailConsumers?.length);
    assert.deepEqual(Object.keys(worker.config.exports ?? {}), []);
    const manifest = worker.config.manifest;
    assert.ok(manifest);
    assert.deepEqual(Object.keys(manifest.modules), [manifest.mainModule]);
    assert.equal(manifest.modules[manifest.mainModule].type, "esm");
    assert.ok(manifest.modules[manifest.mainModule].contents === runtimeScript);
    const convertedBindings = worker.config.env ?? {};
    assert.deepEqual(Object.keys(convertedBindings).sort(), Object.keys(bindings).sort());
    for (const [key, value] of Object.entries(bindings)) {
      const binding = convertedBindings[key];
      assert.ok(binding?.type === "text", "expected only text binding");
      assert.ok(binding.value === value, "unexpected local text binding value");
    }
    const mf = new Miniflare(options);
    try {
      const actualBindings = await mf.getBindings(workerName);
      assert.deepEqual(Object.keys(actualBindings).sort(), Object.keys(bindings).sort());
      for (const [key, value] of Object.entries(bindings)) {
        assert.ok(actualBindings[key] === value, "unexpected runtime local binding value");
      }
      await fn(mf);
      assert.equal(outboundAttempts, expectedOutboundAttempts, "unexpected local runtime outbound attempts");
    } finally {
      await mf.dispose();
    }
  }
  async function checkDenied(
    runtime: InstanceType<typeof Miniflare>,
    url: string,
    init: Parameters<InstanceType<typeof Miniflare>["dispatchFetch"]>[1],
    status: number,
  ) {
    const response = await runtime.dispatchFetch(url, init);
    assert.equal(response.status, status);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/i);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    const json = await response.text();
    assert.doesNotMatch(json, /fixtureOnly|automaticFailoverEnabled|primaryFlag|messageDigest|Bearer |@|https?:|[a-f0-9]{64}|Error:|stack/i);
    assert.equal(json.includes(token), false);
  }

  // A separate inert canary proves the deny handler is effective, not merely
  // configured. The reserved .invalid address cannot represent a real host;
  // expected response is produced by the local deny handler, not the network.
  await withRuntime({}, async (runtime) => {
    const response = await runtime.dispatchFetch("http://127.0.0.1/__fixture/outbound-canary");
    assert.equal(response.status, 503);
    assert.equal(await response.text(), blockMarker);
  }, `export default {
    async fetch() { return fetch("https://abf-isolation-canary.invalid/probe"); }
  }`, 1);

  await withRuntime(vars, async (runtime) => {
    await checkDenied(runtime, fixtureUrl, { method: "POST" }, 403);
    await checkDenied(runtime, fixtureUrl, { method: "POST", headers: { Authorization: "Bearer " + "00".repeat(32) } }, 403);
    await checkDenied(runtime, fixtureUrl, { method: "POST", headers: { "cf-access-jwt-assertion": token } }, 403);
    await checkDenied(runtime, "https://staging.example.test/__fixture/alertbaldwin", { method: "POST", headers }, 404);
    await checkDenied(runtime, fixtureUrl + "?fixture=alternate", { method: "POST", headers }, 404);
    await checkDenied(runtime, "http://127.0.0.1/admin/service/admin/verification", { method: "POST", headers }, 404);
    await checkDenied(runtime, fixtureUrl, { method: "GET", headers }, 405);
    await checkDenied(runtime, fixtureUrl, { method: "POST", headers, body: "caller-controlled content" }, 400);
    for (let index = 0; index < 2; index++) {
      const response = await runtime.dispatchFetch(fixtureUrl, { method: "POST", headers });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("cache-control") ?? "", /no-store/i);
      assert.match(response.headers.get("content-type") ?? "", /application\/json/i);
      assert.equal(response.headers.get("access-control-allow-origin"), null);
      const result = await response.text();
      assert.equal(result.includes(token), false);
      assert.doesNotMatch(result, /messageDigest|replayKey|rawSha256|bodySha256|messageId|authorization|(?:[a-f0-9]{64})|@|https?:|DKIM-Signature|authentication-results/i);
      const actual = JSON.parse(result);
      assert.deepEqual(actual, baseline);
      assert.equal(createHash("sha256").update(JSON.stringify(actual)).digest("hex"), goldenFixtureHash);
    }
  });
  // Each denied configuration launches a separate local-only instance with
  // no real storage or provider bindings, not an actual staging deployment.
  await withRuntime({
    ...vars,
    APP_ENVIRONMENT: "production",
    VERIFICATION_ALERT_ENVIRONMENT: "production",
    HISTORICAL_DATA_ENVIRONMENT: "production",
  }, async (runtime) => checkDenied(runtime, fixtureUrl, { method: "POST", headers }, 404));
  await withRuntime({
    ...vars,
    HISTORICAL_DATA_ENVIRONMENT: "production",
  }, async (runtime) => checkDenied(runtime, fixtureUrl, { method: "POST", headers }, 404));
  await withRuntime({
    ...vars,
    STAGING_SYNTHETIC_FIXTURES_ENABLED: "false",
  }, async (runtime) => checkDenied(runtime, fixtureUrl, { method: "POST", headers }, 404));
  await withRuntime({
    ...vars,
    STAGING_LIVE_PROVIDER_FETCH_ENABLED: "true",
  }, async (runtime) => checkDenied(runtime, fixtureUrl, { method: "POST", headers }, 404));
  await withRuntime({
    ...vars,
    STAGING_EXTERNAL_EMAIL_ENABLED: "true",
  }, async (runtime) => checkDenied(runtime, fixtureUrl, { method: "POST", headers }, 404));
  await withRuntime({
    ...vars,
    ALERT_BALDWIN_FIXTURE_TEST_TOKEN: "",
  }, async (runtime) => checkDenied(runtime, fixtureUrl, { method: "POST", headers }, 403));
}, 60_000);
