import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { approval, config, pins, sha, verify } from "./staging-candidate.mjs";

const account = "f4e7da9b02077b67a28c51909f7e742d";
const root = "https://api.cloudflare.com/client/v4/accounts/" + account;
const worker = "/workers/scripts/" + pins.worker;
const pages = "/pages/projects/" + pins.pages;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const siteHost = "staging.alabamabeachflag.com";
const alias = pins.pages + ".pages.dev";

export function transport(target, token, request = fetch) {
  assert(token && ["api", "site"].includes(target), "missing staging capability");
  return async (path, body) => {
    const suffix = path.slice(worker.length);
    const allowed = target === "site" ? path === pages && !body :
      path.startsWith(worker + "/") && (body ?
        ["/versions?bindings_inherit=strict", "/deployments"].includes(suffix) :
        ["/versions", "/deployments", "/schedules", "/subdomain"].includes(suffix) ||
        (suffix.startsWith("/versions/") && uuid.test(suffix.slice(10))));
    assert(allowed, "unapproved endpoint");
    const headers = { Authorization: "Bearer " + token };
    if (body && !(body instanceof FormData)) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    }
    const res = await request(root + path, { method: body ? "POST" : "GET", headers,
      body, redirect: "error", signal: AbortSignal.timeout(60000) });
    assert(res.ok, "Cloudflare HTTP " + res.status);
    const data = await res.json();
    assert(data.success === true && data.result, "unverified Cloudflare response");
    return data.result;
  };
}

export async function deny(host, path, request = fetch) {
  const result = await request("https://" + host + path, {
    method: "GET", redirect: "manual", signal: AbortSignal.timeout(12000)
  });
  await result.body?.cancel();
  if ([401, 403].includes(result.status)) return;
  assert([302, 303, 307].includes(result.status), "anonymous access not denied");
  const url = new URL(result.headers.get("location"));
  assert(url.protocol === "https:" && url.hostname.endsWith(".cloudflareaccess.com") &&
    url.pathname.startsWith("/cdn-cgi/access/login/"), "unexpected Access redirect");
}
const sorted = v => [...v.resources.bindings].sort((a,b) => a.name.localeCompare(b.name));
export function validateVersion(v, cfg) {
  assert.match(v.id, uuid);
  assert.equal(v.metadata.has_preview, false);
  const r = v.resources;
  assert.equal(r.script_runtime.migration_tag, cfg.migrations.at(-1).tag);
  assert.equal(r.script_runtime.compatibility_date, cfg.compatibility_date);
  assert.deepEqual(r.script_runtime.compatibility_flags, cfg.compatibility_flags);
  assert.deepEqual([...r.script.handlers].sort(), ["fetch", "scheduled"]);
  assert(r.script.etag);
  const bindings = new Map(r.bindings.map(x => [x.name, x]));
  assert.equal(bindings.size, r.bindings.length);
  assert.equal(bindings.size, Object.keys(cfg.vars).length + 7);
  for (const [key, value] of Object.entries(cfg.vars)) {
    const b = bindings.get(key);
    assert(b?.type === "plain_text" && b.text === value, "staging variable mismatch");
  }
  const kv = bindings.get("BEACH_DATA"), db = bindings.get("HISTORICAL_DATA");
  assert(kv?.type === "kv_namespace" && kv.namespace_id === cfg.kv_namespaces[0].id);
  assert(db?.type === "d1" && db.database_id === cfg.d1_databases[0].database_id);
  for (const {name, class_name} of cfg.durable_objects.bindings) {
    const b = bindings.get(name);
    assert(b?.type === "durable_object_namespace" && b.class_name === class_name && b.namespace_id && !b.script_name);
  }
  const secrets = r.bindings.filter(x => x.type === "secret_text");
  assert(secrets.length === 3 && secrets.every(x => Object.keys(x).length === 2));
  assert(bindings.get("ACCESS_ROUTINE_EVENT_SERVICE_TOKENS")?.type === "secret_text");
}
async function snapshot(call) {
  const [deploy, schedules, sub, versions] = await Promise.all(
    ["/deployments", "/schedules", "/subdomain", "/versions"].map(path => call(worker + path)));
  assert.deepEqual(schedules.schedules, []);
  assert(sub.enabled === true && sub.previews_enabled === false);
  const d = deploy.deployments[0];
  assert.match(d.id, uuid);
  assert(d.versions.length === 1 && d.versions[0].percentage === 100);
  const active = d.versions[0].version_id;
  assert.match(active, uuid);
  return { active, latest: versions.items[0].id, baseline: sha(d.id + "/" + active) };
}

export function uploadBody(current, files) {
  const form = new FormData();
  const { compatibility_date, compatibility_flags } = current.resources.script_runtime;
  // Inherit from the verified latest staging version. Never submit binding values or migrations.
  form.set("metadata", JSON.stringify({ main_module: "index.js", compatibility_date, compatibility_flags,
    bindings: sorted(current).map(({name}) => ({ name, type: "inherit" })),
    annotations: { "workers/message": "ABF staging " + pins.api } }));
  for (const [name, type] of [["index.js", "application/javascript+module"], ["index.js.map", "application/source-map"]])
    form.set(name, new Blob([files(name)], { type }), name);
  return form;
}

export async function releaseApi(call, cfg, files, probe = deny, expected = pins.workerBaseline) {
  const before = await snapshot(call);
  assert(before.baseline === expected && before.latest === before.active, "staging version drift");
  const old = await call(worker + "/versions/" + before.active);
  assert.equal(old.id, before.active);
  validateVersion(old, cfg);
  await probe(siteHost, "/admin/service/admin/beach-events");
  const uploaded = await call(worker + "/versions?bindings_inherit=strict", uploadBody(old, files));
  assert.match(uploaded.id, uuid);
  assert.notEqual(uploaded.id, old.id);
  const next = await call(worker + "/versions/" + uploaded.id);
  assert.equal(next.id, uploaded.id);
  validateVersion(next, cfg);
  assert.notEqual(old.resources.script.etag, next.resources.script.etag);
  assert.deepEqual(old.resources.script_runtime, next.resources.script_runtime);
  assert.deepEqual(old.resources.script.named_handlers, next.resources.script.named_handlers);
  assert(JSON.stringify(sorted(old)) === JSON.stringify(sorted(next)), "unexpected binding change");
  const fresh = await snapshot(call);
  assert(fresh.baseline === expected && fresh.latest === next.id, "staging changed during upload");
  await call(worker + "/deployments", { strategy: "percentage", versions: [{ version_id: next.id, percentage: 100 }] });
  const after = await snapshot(call);
  assert(after.active === next.id && after.latest === next.id, "activation not verified");
  await probe(siteHost, "/admin/service/admin/beach-events");
}

function validatePages(p) {
  assert(p.name === pins.pages && p.production_branch === "main" && !p.source);
  assert.deepEqual([...p.domains].sort(), [alias, siteHost].sort());
  assert.equal(Object.keys(p.deployment_configs.production.env_vars ?? {}).length, 0);
  const d = p.canonical_deployment;
  assert.match(d.id, uuid);
  assert(d.latest_stage.status === "success" && d.environment === "production" && !d.is_skipped);
  return d;
}
export async function releaseSite(call, upload, probe = deny, expected = pins.pagesBaseline) {
  const old = validatePages(await call(pages));
  assert.equal(sha(old.id), expected, "staging Pages deployment drift");
  const check = async d => {
    const url = new URL(d.url);
    assert(url.protocol === "https:" && /^[a-f0-9]+$/.test(url.hostname.split(".")[0]) &&
      url.hostname.split(".").slice(1).join(".") === alias);
    for (const host of [siteHost, alias, url.hostname]) await probe(host, "/admin/");
  };
  await check(old);
  assert.equal(validatePages(await call(pages)).id, old.id);
  upload();
  const next = validatePages(await call(pages));
  assert(next.id !== old.id && next.deployment_trigger.metadata.commit_hash === pins.site &&
    next.deployment_trigger.metadata.branch === "main", "site release not verified");
  await check(next);
}
function uploadPages(token) {
  const cwd = mkdtempSync(resolve(tmpdir(), "abf-pages-"));
  try {
    execFileSync(process.execPath, [resolve("node_modules/wrangler/bin/wrangler.js"),
      "pages", "deploy", resolve("../candidate/site"), "--project-name", pins.pages,
      "--branch", "main", "--commit-hash", pins.site, "--no-bundle"], {
      cwd, stdio: "ignore", timeout: 240000,
      env: { HOME: cwd, PATH: process.env.PATH, CI: "true", CLOUDFLARE_ACCOUNT_ID: account,
        CLOUDFLARE_API_TOKEN: token, WRANGLER_SEND_METRICS: "false" }
    });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}
if (import.meta.main) {
  const target = process.argv[2], e = process.env;
  try {
    approval(e, target, e.DIGEST);
    verify("../candidate", e.GITHUB_SHA, e.DIGEST);
    const cfg = config("wrangler.staging.jsonc");
    const call = transport(target, e.STAGING_TOKEN);
    if (target === "api") await releaseApi(call, cfg, name => readFileSync("../candidate/api/" + name));
    else await releaseSite(call, () => uploadPages(e.STAGING_TOKEN));
    console.log("Staging " + target + " deployment and anonymous denial verified. Complete restricted smoke tests.");
  } catch {
    console.error("Staging " + target + " stopped. Treat release state as uncertain. Inspect deployment history before any action. Do not retry.");
    process.exitCode = 1;
  }
}
