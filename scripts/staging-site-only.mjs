import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pins, sha, source } from "./staging-candidate.mjs";
import { deny } from "./release-staging-candidate.mjs";

const repository = "sparkelectric21/alabamabeachflag-api";
const workflow = ".github/workflows/abf-staging-site-only.yml";
const account = "f4e7da9b02077b67a28c51909f7e742d";
const root = "https://api.cloudflare.com/client/v4/accounts/" + account;
const stagingHost = "staging.alabamabeachflag.com";
const alias = pins.pages + ".pages.dev";
export const worker = "alabamabeachflag-dashboard-staging";
const target = "/workers/scripts/" + worker;
const bootstrap = "1e001b1201f77d947a6ffa2bdc14546123f74000a22581931622d251344bac0e";
const bootstrapEtag = "382ddb1c8c627b4bd1e6870bb92283b87151024ddbc516cfb8da15b9d8bccfad";
const pinnedBundle = "b5a0a78bdf305e1f2dfebeefc491785d410e405b11d485cb3a9d3c16960a2263";
const compatibility = "2026-12-23";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const denials = [
  "/pages/projects/alabamabeachflag-site",
  "/pages/projects/alabamabeachflag-site-staging",
  "/workers/scripts/alabamabeachflag-api/deployments",
  "/workers/scripts/alabamabeachflag-ipaws-production/deployments",
  "/workers/scripts/alabamabeachflag-ipaws-staging/deployments",
  "/workers/scripts/alabamabeachflag-api-staging/deployments"
];
const assetPath = /^(admin\/[\w/-]+\.(css|js|html)|resources\/[\w/-]+\.html|[a-z0-9-]+\.(png|html|css|js)|_headers)$/;
const confirmations = { verify: "VERIFY_STAGING_SITE_ONLY", scope: "VERIFY_STAGING_SITE_SCOPE", release: "RELEASE_STAGING_SITE_ONLY" };
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
export function dispatch(e) {
  assert.equal(e.GITHUB_REPOSITORY, repository);
  assert.equal(e.GITHUB_REF, "refs/heads/main");
  assert.equal(e.GITHUB_WORKFLOW_REF, repository + "/" + workflow + "@refs/heads/main");
  assert.equal(e.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(e.GITHUB_RUN_ATTEMPT, "1");
  assert.match(e.GITHUB_RUN_ID ?? "", /^[1-9]\d*$/);
  assert.match(e.GITHUB_SHA ?? "", /^[a-f0-9]{40}$/);
  assert.equal(e.SITE_COMMIT, pins.site);
  assert(Object.hasOwn(confirmations, e.MODE));
  assert.equal(e.CONFIRM, confirmations[e.MODE]);
}
export function approval(e, digest) {
  dispatch(e);
  assert(["scope", "release"].includes(e.MODE));
  assert.equal(e.RELEASE_ENABLED, "false", "legacy staging pilot must stay disabled");
  assert.match(digest ?? "", /^[a-f0-9]{64}$/);
  const purpose = e.MODE === "scope" ? "site-scope" : "site-only";
  assert.equal(e.APPROVAL, [purpose, e.GITHUB_RUN_ID, digest].join("/"), "missing exact site-only approval");
}
function regular(path) {
  const f = lstatSync(path);
  assert(f.isFile() && f.nlink === 1 && f.size > 0, "nonempty unlinked regular file required");
  return readFileSync(path);
}
function files(dir, prefix = "") {
  assert(lstatSync(dir).isDirectory(), "directory required");
  const entries = readdirSync(dir);
  assert(entries.length > 0, "empty asset directory");
  return entries.flatMap(name => {
    assert(/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(name), "unsafe asset name");
    const path = resolve(dir, name), s = lstatSync(path);
    return s.isDirectory() ? files(path, prefix + name + "/") : [prefix + name];
  }).sort();
}
export function assetInventory(dir) {
  const assets = [], checksums = {};
  for (const name of files(dir)) {
    assert(assetPath.test(name), "unexpected asset");
    const bytes = regular(resolve(dir, name));
    const blob = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
    assets.push([name, blob]);
    checksums[name] = sha(bytes);
  }
  assert(assets.length > 0, "empty asset tree");
  return { digest: sha(JSON.stringify(assets)), checksums };
}
// These immutable headers mirror the pinned Pages /admin/* policy, plus noindex.
const handler = String.raw`const security={
  'cache-control':'no-store, max-age=0',
  'content-security-policy':"default-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
  'permissions-policy':'camera=(), geolocation=(), microphone=()',
  'referrer-policy':'no-referrer',
  'x-content-type-options':'nosniff',
  'x-frame-options':'DENY',
  'x-robots-tag':'noindex, nofollow'
};
const types={html:'text/html; charset=utf-8',css:'text/css; charset=utf-8',js:'text/javascript; charset=utf-8'};
function fail(status,extra={}){return new Response(null,{status,headers:{...security,...extra}})}
export default { async fetch(request) {
  const url = new URL(request.url);
  if(url.protocol!=='https:'||url.host!=='staging.alabamabeachflag.com')return fail(403);
  if(!['GET','HEAD'].includes(request.method))return fail(405,{allow:'GET, HEAD'});
  let path=url.pathname;
  if(!path.startsWith('/admin/')||path==='/admin/service'||path.startsWith('/admin/service/'))return fail(404);
  if (path.includes('%') || path.includes('\\')) return fail(404);
  if (path.endsWith('/')) path += 'index.html';
  else if (Object.hasOwn(files,path+'/index.html')) return fail(308,{location:path+'/'+url.search});
  if(!Object.hasOwn(files,path))return fail(404);
  const [encoded,digest]=files[path];
  const content=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
  return new Response(request.method==='HEAD'?null:content,{status:200,headers:{...security,'content-type':types[path.split('.').at(-1)],'content-length':String(content.length),'x-abf-dashboard-asset-sha256':digest}});
}};
`;
export function generateBundle(dir) {
  const assets = {};
  for (const name of files(dir).filter(name => name.startsWith("admin/"))) {
    assert(/^admin\/[\w/-]+\.(html|css|js)$/.test(name), "unexpected dashboard asset");
    assert(!name.startsWith("admin/service/"), "API namespace is forbidden");
    const bytes = regular(resolve(dir, name));
    assets["/" + name] = [bytes.toString("base64"), sha(bytes)];
  }
  assert(Object.hasOwn(assets, "/admin/index.html"), "dashboard entrypoint required");
  const code = "const files=" + JSON.stringify(assets) + ";\n" + handler;
  assert(Buffer.byteLength(code) <= 1024 * 1024, "dashboard bundle exceeds reviewed limit");
  return code;
}
export function manifest(dir, control, run, expectedAssets = pins.assets) {
  const site = resolve(dir, "site");
  const { digest, checksums } = assetInventory(site);
  assert.equal(digest, expectedAssets, "site inventory or bytes changed");
  const code = generateBundle(site);
  if (expectedAssets === pins.assets) assert.equal(sha(code), pinnedBundle, "reviewed dashboard module hash differs");
  assert.equal(regular(resolve(dir, "index.js")).toString(), code, "bundle differs from sealed assets");
  return JSON.stringify({
    schema: "abf-staging-dashboard-worker-v1", control, run, site: pins.site, siteTree: pins.siteTree,
    assets: digest, worker, bootstrap, bootstrapEtag, stagingApiCandidate: pins.api,
    bundleSha256: sha(code), checks: ["site-check", "governance", "dashboard-worker-safeguards"], checksums
  }) + "\n";
}
export function verify(dir, control, run, digest, expectedAssets = pins.assets) {
  assert(lstatSync(dir).isDirectory());
  assert.deepEqual(readdirSync(dir).sort(), ["index.js", "manifest.json", "site"]);
  const data = regular(resolve(dir, "manifest.json"));
  assert.equal(sha(data), digest, "manifest mismatch");
  assert.equal(data.toString(), manifest(dir, control, run, expectedAssets), "artifact mismatch");
  return regular(resolve(dir, "index.js"));
}
function pack(site, target, control, run) {
  source(site, "site");
  mkdirSync(target);
  mkdirSync(resolve(target, "site"));
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: site, encoding: "utf8" }).split("\0");
  for (const file of tracked.filter(name => assetPath.test(name))) {
    const to = resolve(target, "site", file);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, regular(resolve(site, file)), { flag: "wx" });
  }
  writeFileSync(resolve(target, "index.js"), generateBundle(resolve(target, "site")), { flag: "wx" });
  const data = manifest(target, control, run);
  writeFileSync(resolve(target, "manifest.json"), data, { flag: "wx" });
  return sha(data);
}
export async function verifyDenials(token, request = fetch) {
  assert(token, "missing individual dashboard Worker credential");
  for (const path of denials) {
    const res = await request(root + path, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(20000),
      headers: { Authorization: "Bearer " + token }
    });
    await res.body?.cancel();
    assert([401, 403].includes(res.status), "credential scope denied verification");
  }
}
// No arbitrary method, URL, account, script or route can be passed to this transport.
export function transport(token, request = fetch) {
  assert(token, "missing individual dashboard Worker credential");
  return async (method, path, body) => {
    const get = method === "GET" &&
      (["/versions", "/deployments", "/schedules", "/subdomain"].includes(path) ||
       (path.startsWith("/versions/") && uuid.test(path.slice(10))));
    const post = method === "POST" && ["/versions?bindings_inherit=strict", "/deployments"].includes(path);
    assert(get || post, "unapproved dashboard API operation");
    assert(!get || body === undefined);
    const headers = { Authorization: "Bearer " + token };
    if (body && !(body instanceof FormData)) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    }
    const res = await request(root + target + path, {
      method, headers, body, redirect: "error", signal: AbortSignal.timeout(60000)
    });
    assert(res.ok, "dashboard API request failed");
    const data = await res.json();
    assert(data.success === true && data.result && (!data.errors || data.errors.length === 0), "invalid dashboard API result");
    return data.result;
  };
}
export function validateVersion(v) {
  assert.match(v.id, uuid);
  const r = v.resources;
  assert.deepEqual(r.bindings, []);
  assert.deepEqual(r.script.handlers, ["fetch"]);
  assert.match(r.script.etag, /^[a-f0-9]{64}$/);
  assert.equal(r.script_runtime.compatibility_date, compatibility);
  assert.equal(r.script_runtime.usage_model, "standard");
  assert.deepEqual(r.script_runtime.compatibility_flags ?? [], []);
  assert(!r.script_runtime.migration_tag && !r.script_runtime.limits && !r.script_runtime.placement);
  // Individual version metadata may indicate a preview capability, but the
  // separately verified worker-level settings must disable ALL preview URLs.
}
export async function snapshot(call) {
  const [deploy, versions, schedules, subdomain] = await Promise.all(
    ["/deployments", "/versions", "/schedules", "/subdomain"].map(p => call("GET", p)));
  assert.deepEqual(schedules.schedules, []);
  assert(subdomain.enabled === false && subdomain.previews_enabled === false, "Worker must remain unrouted by dev/preview URLs");
  const d = deploy.deployments[0], latest = versions.items[0];
  assert.match(d.id, uuid);
  assert.equal(d.strategy, "percentage");
  assert.equal(d.versions.length, 1);
  assert.equal(d.versions[0].percentage, 100);
  const active = d.versions[0].version_id;
  assert.match(active, uuid);
  assert.match(latest.id, uuid);
  const version = await call("GET", "/versions/" + active);
  validateVersion(version);
  assert.equal(version.id, active);
  return { deployment: d.id, active, latest: latest.id, version };
}
async function requireBootstrap(call, baseline, etag, next) {
  const state = await snapshot(call);
  assert.equal(sha(state.deployment + "/" + state.active), baseline, "dashboard active deployment drift");
  assert.equal(state.version.resources.script.etag, etag, "dashboard bootstrap bytes drift");
  assert.equal(state.latest, next ?? state.active, "unexpected uploaded dashboard version");
  return state;
}
async function checkAccess(probe) {
  for (const host of [stagingHost, alias]) {
    await probe(host, "/admin/");
    await probe(host, "/admin/service/admin/beach-events");
  }
}
export async function execute(e, { request = fetch, probe = deny, call, bundle, expectedBaseline = bootstrap, expectedEtag = bootstrapEtag } = {}) {
  approval(e, e.DIGEST);
  await verifyDenials(e.STAGING_TOKEN, request);
  const api = call ?? transport(e.STAGING_TOKEN, request);
  const before = await requireBootstrap(api, expectedBaseline, expectedEtag);
  await checkAccess(probe);
  if (e.MODE === "scope") return "scope";
  assert.equal(e.MODE, "release");
  assert(Buffer.isBuffer(bundle) && bundle.length > 0 && bundle.length <= 1024 * 1024, "sealed module required");
  const annotation = "ABF dashboard-only " + e.GITHUB_RUN_ID + " " + sha(bundle);
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify({
    main_module: "index.js", bindings: [], compatibility_date: compatibility,
    compatibility_flags: [], usage_model: "standard",
    annotations: {"workers/message": annotation, "workers/commit_sha": pins.site}
  })], {type:"application/json"}));
  form.append("index.js", new Blob([bundle], {type:"application/javascript+module"}), "index.js");
  const uploaded = await api("POST", "/versions?bindings_inherit=strict", form);
  assert.match(uploaded.id, uuid);
  assert.notEqual(uploaded.id, before.active);
  const candidate = await api("GET", "/versions/" + uploaded.id);
  validateVersion(candidate);
  assert.equal(candidate.id, uploaded.id);
  assert.notEqual(candidate.resources.script.etag, expectedEtag);
  assert.equal(candidate.annotations?.["workers/message"], annotation);
  assert.equal(candidate.annotations?.["workers/commit_sha"], pins.site);
  await requireBootstrap(api, expectedBaseline, expectedEtag, uploaded.id);
  await verifyDenials(e.STAGING_TOKEN, request);
  const deployed = await api("POST", "/deployments", {
    strategy:"percentage", versions:[{version_id:uploaded.id, percentage:100}],
    annotations:{"workers/message": annotation}
  });
  assert.match(deployed.id, uuid);
  const after = await snapshot(api);
  assert.equal(after.deployment, deployed.id);
  assert.notEqual(after.deployment, before.deployment);
  assert.equal(after.active, uploaded.id);
  assert.equal(after.latest, uploaded.id);
  assert.equal(after.version.resources.script.etag, candidate.resources.script.etag);
  await verifyDenials(e.STAGING_TOKEN, request);
  await checkAccess(probe);
  return "release";
}
if (import.meta.main) {
  const e = process.env, op = process.argv[2];
  try {
    dispatch(e);
    assert.equal(git("rev-parse", "HEAD"), e.GITHUB_SHA);
    assert.equal(git("rev-parse", "origin/main"), e.GITHUB_SHA);
    if (op === "sources" || op === "pack") {
      source("../site", "site");
      if (op === "pack") {
        const digest = pack("../site", "../site-only-candidate", e.GITHUB_SHA, e.GITHUB_RUN_ID);
        appendFileSync(e.GITHUB_OUTPUT, "digest=" + digest + "\n");
        appendFileSync(e.GITHUB_STEP_SUMMARY,
          "### Verified dashboard-only staging artifact\n\nRun " + e.GITHUB_RUN_ID +
          "; manifest SHA-256: `" + digest + "`\n\nNo API artifact, Pages release, route or API release job. Review independently before any protected scope check or release.\n");
      }
    } else {
      assert(["gate", "execute"].includes(op));
      approval(e, e.DIGEST);
      verify("../site-only-candidate", e.GITHUB_SHA, e.GITHUB_RUN_ID, e.DIGEST);
      if (op === "execute") {
        assert.equal(git("ls-remote", "https://github.com/" + repository + ".git", "refs/heads/main").split(/\s+/)[0], e.GITHUB_SHA);
        const bundle = verify("../site-only-candidate", e.GITHUB_SHA, e.GITHUB_RUN_ID, e.DIGEST);
        const result = await execute(e, { bundle });
        console.log(result === "scope" ?
          "Dedicated dashboard Worker bootstrap GET and fixed production/API/Pages denials verified. No writes attempted. Effective write-scope policy still requires independent review." :
          "Dedicated dashboard Worker activation verified. No route change attempted. Independent production/API/Pages readback and protected route attachment/smoke tests remain required.");
      }
    }
  } catch {
    console.error("Site-only control stopped. If release was attempted, inspect staging history before any action. Do not retry.");
    process.exitCode = 1;
  }
}
