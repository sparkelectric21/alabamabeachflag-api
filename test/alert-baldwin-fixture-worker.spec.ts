import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import fixtureWorker, { handleAlertBaldwinFixtureRequest } from "./fixtures/alert-baldwin-fixture-worker";
import { runAlertBaldwinStagingFixture } from "../src/local/alertBaldwinStagingFixtureRunner";
import type { Env } from "../src/types";

// Fixed, test-only token, unrelated to any actual Cloudflare credential.
const token = "42".repeat(32);
const endpoint = "http://127.0.0.1/__fixture/alertbaldwin";
const goldenFixtureHash = "407aa11499c4d6b262629f490f35f0475f5fd9cec0e06a09840fad1bbcf67987";
const fixtureEnv = {
  APP_ENVIRONMENT: "staging",
  VERIFICATION_ALERT_ENVIRONMENT: "staging",
  HISTORICAL_DATA_ENVIRONMENT: "staging",
  STAGING_SYNTHETIC_FIXTURES_ENABLED: "true",
  STAGING_LIVE_PROVIDER_FETCH_ENABLED: "false",
  STAGING_EXTERNAL_EMAIL_ENABLED: "false",
  ALERT_BALDWIN_FIXTURE_TEST_TOKEN: token,
};
type FixtureEnv = Parameters<typeof handleAlertBaldwinFixtureRequest>[1];
type Overrides = Record<string, unknown>;

function request(url = endpoint, init: RequestInit = {}): Request {
  return new Request(url, {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
    ...init,
  });
}

async function withTraps<T>(overrides: Overrides, fn: (env: FixtureEnv) => Promise<T>): Promise<T> {
  const attempts: string[] = [];
  const blocked = (kind: string): never => {
    attempts.push(kind);
    throw new Error("synthetic side effect blocked");
  };
  const allowed = new Set(Object.keys(fixtureEnv));
  const properties = Object.freeze({
    ...fixtureEnv,
    ...overrides,
    BEACH_DATA: "must-never-read-kv",
    HISTORICAL_DATA: "must-never-read-d1",
    REFRESH_COORDINATOR: "must-never-read-do",
    VERIFICATION_COORDINATOR: "must-never-read-do",
    VERIFICATION_ALERT_EMAIL: "must-never-read-mail",
    REFRESH_SECRET: "must-never-read-legacy-secret",
    ACCESS_TEAM_DOMAIN: "must-never-read-actual-auth",
  });
  const env = new Proxy(properties, {
    get(target, key, receiver) {
      if (!allowed.has(String(key))) return blocked("read:" + String(key));
      return Reflect.get(target, key, receiver);
    },
    has(target, key) {
      if (!allowed.has(String(key))) return blocked("has:" + String(key));
      return Reflect.has(target, key);
    },
    ownKeys() { return blocked("enumerate bindings"); },
    set() { return blocked("write binding"); },
    defineProperty() { return blocked("define binding"); },
    deleteProperty() { return blocked("delete binding"); },
    setPrototypeOf() { return blocked("change bindings prototype"); },
  }) as unknown as FixtureEnv;
  const fetchBefore = globalThis.fetch;
  const keys = ["log", "warn", "error", "info", "debug"] as const;
  const logs = keys.map((key) => console[key]);
  globalThis.fetch = async () => blocked("outbound fetch");
  keys.forEach((key) => { console[key] = () => blocked("console " + key); });
  try {
    return await fn(env);
  } finally {
    globalThis.fetch = fetchBefore;
    keys.forEach((key, i) => { console[key] = logs[i]; });
    assert.deepEqual(attempts, []);
  }
}

async function expectDenial(req: Request, status: number, overrides: Overrides = {}) {
  const result = await withTraps(overrides, (env) => handleAlertBaldwinFixtureRequest(req, env));
  assert.equal(result.status, status);
  assert.match(result.headers.get("cache-control") ?? "", /(?:^|[, ]+)no-store(?:$|[, ]+)/i);
  assert.equal(result.headers.get("access-control-allow-origin"), null);
  assert.equal(result.headers.get("location"), null);
  const text = await result.text();
  assert.doesNotMatch(text, /fixtureOnly|automaticFailoverEnabled|primaryFlag|messageDigest|Bearer |@|https?:|[a-f0-9]{64}|must-never-read|Error:|stack/i);
}

const deniedGates: [string, Overrides][] = [
  ["production labels", { APP_ENVIRONMENT: "production", VERIFICATION_ALERT_ENVIRONMENT: "production", HISTORICAL_DATA_ENVIRONMENT: "production" }],
  ["missing APP label", { APP_ENVIRONMENT: undefined }],
  ["missing verification label", { VERIFICATION_ALERT_ENVIRONMENT: undefined }],
  ["missing history label", { HISTORICAL_DATA_ENVIRONMENT: undefined }],
  ["ambiguous APP label", { APP_ENVIRONMENT: "production" }],
  ["ambiguous verification label", { VERIFICATION_ALERT_ENVIRONMENT: "production" }],
  ["ambiguous history label", { HISTORICAL_DATA_ENVIRONMENT: "production" }],
  ["unknown environment labels", { APP_ENVIRONMENT: "preview", VERIFICATION_ALERT_ENVIRONMENT: "preview", HISTORICAL_DATA_ENVIRONMENT: "preview" }],
  ["missing fixture flag", { STAGING_SYNTHETIC_FIXTURES_ENABLED: undefined }],
  ["disabled fixture flag", { STAGING_SYNTHETIC_FIXTURES_ENABLED: "false" }],
  ["malformed fixture flag", { STAGING_SYNTHETIC_FIXTURES_ENABLED: "TRUE" }],
  ["missing live flag", { STAGING_LIVE_PROVIDER_FETCH_ENABLED: undefined }],
  ["enabled live flag", { STAGING_LIVE_PROVIDER_FETCH_ENABLED: "true" }],
  ["malformed live flag", { STAGING_LIVE_PROVIDER_FETCH_ENABLED: "FALSE" }],
  ["missing email flag", { STAGING_EXTERNAL_EMAIL_ENABLED: undefined }],
  ["enabled email flag", { STAGING_EXTERNAL_EMAIL_ENABLED: "true" }],
  ["malformed email flag", { STAGING_EXTERNAL_EMAIL_ENABLED: "FALSE" }],
];
for (const [label, env] of deniedGates) {
  test("fixture HTTP endpoint rejects " + label + " even with correct authorization", async () => {
    await expectDenial(request(), 404, env);
  });
}

for (const [label, headers] of [
  ["no authorization", {}],
  ["wrong token", { Authorization: "Bearer " + "99".repeat(32) }],
  ["short token", { Authorization: "Bearer 123" }],
  ["uppercase hex", { Authorization: "Bearer " + "AB".repeat(32) }],
  ["wrong scheme", { Authorization: "Basic " + token }],
  ["doubled separator", { Authorization: "Bearer  " + token }],
  ["comma-separated credentials", { Authorization: "Bearer " + token + ", Bearer " + token }],
  ["spoofed Access JWT", { "cf-access-jwt-assertion": token }],
  ["spoofed legacy secret", { "x-refresh-secret": token }],
  ["spoofed custom token", { "x-fixture-token": token }],
] as const) {
  test("fixture HTTP endpoint rejects " + label, async () => {
    await expectDenial(request(endpoint, { headers }), 403);
  });
}

// A blank, short or malformed binding never authorizes a synthetically
// correct-looking request. Test token itself is not a hosted service identity.
for (const [label, value] of [
  ["missing", undefined], ["empty", ""], ["short", "4"], ["nonhex", "x".repeat(64)],
]) {
  test("fixture HTTP endpoint rejects " + label + " local authorization binding", async () => {
    await expectDenial(request(), 403, { ALERT_BALDWIN_FIXTURE_TEST_TOKEN: value });
  });
}

for (const url of [
  "https://127.0.0.1/__fixture/alertbaldwin",
  "http://localhost/__fixture/alertbaldwin",
  "http://127.0.0.1:8080/__fixture/alertbaldwin",
  "http://127.0.0.2/__fixture/alertbaldwin",
  "http://[::1]/__fixture/alertbaldwin",
  "https://staging.example.test/__fixture/alertbaldwin",
  "http://127.0.0.1/",
  "http://127.0.0.1/admin/service/admin/verification",
  endpoint + "/",
  endpoint + "?fixture=alternate",
  endpoint + "#unused",
  "http://127.0.0.1/__fixture/alertbaldwin%2f",
]) {
  test("fixture endpoint does not serve unexpected origin/path: " + url, async () => {
    await expectDenial(request(url), 404);
  });
}

for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
  test("fixture endpoint rejects authenticated " + method, async () => {
    await expectDenial(request(endpoint, { method }), 405);
  });
}
test("fixture endpoint rejects any caller-provided body", async () => {
  await expectDenial(request(endpoint, { body: '{"primaryFlag":"red","doNotVerify":true}' }), 400);
});
test("fixture endpoint rejects declared nonempty body", async () => {
  await expectDenial(request(endpoint, { headers: {
    Authorization: "Bearer " + token, "content-length": "2",
  } }), 400);
});

test("fixture endpoint rejects even an explicitly supplied empty body or transfer encoding", async () => {
  await expectDenial(request(endpoint, { body: "" }), 400);
  await expectDenial(request(endpoint, { headers: {
    Authorization: "Bearer " + token, "transfer-encoding": "chunked",
  } }), 400);
});

test("fixture preserves bodyless workerd POST transport with explicit zero length and stream EOF", async () => {
  const eof = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
  const req = request(endpoint, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "content-length": "0" },
    body: eof,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  const response = await withTraps({}, (env) => handleAlertBaldwinFixtureRequest(req, env));
  assert.equal(response.status, 200);
  assert.equal(createHash("sha256").update(JSON.stringify(await response.json())).digest("hex"), goldenFixtureHash);
});

test("fixture rejects a forged zero length with an actual nonempty stream", async () => {
  const data = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new TextEncoder().encode("untrusted caller data")); controller.close();
  } });
  await expectDenial(request(endpoint, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "content-length": "0" },
    body: data,
    duplex: "half",
  } as RequestInit & { duplex: "half" }), 400);
});

test("fixture refuses an unknown-length stream even if empty", async () => {
  const eof = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
  await expectDenial(request(endpoint, {
    method: "POST",
    body: eof,
    duplex: "half",
  } as RequestInit & { duplex: "half" }), 400);
});

test("fixture times out a stalled zero-length stream and does not await stalled cancellation", async () => {
  let cancelled = false;
  const stalled = new ReadableStream<Uint8Array>({
    pull() { return new Promise<void>(() => {}); },
    cancel() { cancelled = true; return new Promise<void>(() => {}); },
  });
  const start = Date.now();
  await expectDenial(request(endpoint, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "content-length": "0" },
    body: stalled,
    duplex: "half",
  } as RequestInit & { duplex: "half" }), 400);
  assert.equal(cancelled, true);
  assert.ok(Date.now() - start < 4_000);
});

test("fixture endpoint suppresses unexpected internal exception details", async () => {
  const caught = await handleAlertBaldwinFixtureRequest(request(), new Proxy(fixtureEnv, {
    get() { throw new Error("private-fixture-exception-detail-" + token); },
  }) as unknown as FixtureEnv);
  assert.equal(caught.status, 500);
  assert.deepEqual(await caught.json(), { error: "fixture_failed" });
  assert.match(caught.headers.get("cache-control") ?? "", /no-store/i);
});

test("fixture default entrypoint contains only the fetch handler", () => {
  assert.deepEqual(Object.keys(fixtureWorker), ["fetch"]);
  assert.equal(fixtureWorker.fetch, handleAlertBaldwinFixtureRequest);
});

test("authorized requests run fixed synthetic scenarios with no network, mail or storage and exact golden output", async () => {
  const baseline = await runAlertBaldwinStagingFixture(fixtureEnv as unknown as Env);
  const outputs = await withTraps({}, async (env) => {
    const responses = await Promise.all([fixtureWorker.fetch(request(), env), fixtureWorker.fetch(request(), env)]);
    return await Promise.all(responses.map(async (response) => {
      assert.equal(response.status, 200);
      assert.match(response.headers.get("cache-control") ?? "", /no-store/i);
      assert.match(response.headers.get("content-type") ?? "", /application\/json/i);
      assert.equal(response.headers.get("access-control-allow-origin"), null);
      const text = await response.text();
      assert.doesNotMatch(text, /messageDigest|replayKey|rawSha256|bodySha256|messageId|authorization|(?:[a-f0-9]{64})|@|https?:|must-never-read|DKIM-Signature|authentication-results/i);
      return JSON.parse(text);
    }));
  });
  for (const output of outputs) {
    assert.deepEqual(output, baseline);
    assert.equal(createHash("sha256").update(JSON.stringify(output)).digest("hex"), goldenFixtureHash);
    assert.equal(output.fixtureOnly, true);
    assert.equal(output.comparisonOnly, true);
    assert.equal(output.automaticFailoverEnabled, false);
    assert.equal(output.checks.length, 19);
    assert.ok(output.checks.every((check: { passed: boolean }) => check.passed === true));
  }
});
