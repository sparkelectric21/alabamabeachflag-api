import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { pins, sha, source } from "./staging-candidate.mjs";
import { deny, releaseSite, transport } from "./release-staging-candidate.mjs";

const repository = "sparkelectric21/alabamabeachflag-api";
const workflow = ".github/workflows/abf-staging-site-only.yml";
const account = "f4e7da9b02077b67a28c51909f7e742d";
const root = "https://api.cloudflare.com/client/v4/accounts/" + account;
const stagingHost = "staging.alabamabeachflag.com";
const alias = pins.pages + ".pages.dev";
const project = "/pages/projects/" + pins.pages;
const denials = [
  "/pages/projects/alabamabeachflag-site",
  "/workers/scripts/alabamabeachflag-api/deployments",
  "/workers/scripts/alabamabeachflag-ipaws-production/deployments",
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
export function manifest(dir, control, run, expectedAssets = pins.assets) {
  const { digest, checksums } = assetInventory(resolve(dir, "site"));
  assert.equal(digest, expectedAssets, "site inventory or bytes changed");
  return JSON.stringify({
    schema: "abf-staging-site-only-v1", control, run, site: pins.site, siteTree: pins.siteTree,
    assets: digest, pages: pins.pages, pagesBaseline: pins.pagesBaseline,
    stagingApiCandidate: pins.api, checks: ["site-check", "governance", "site-only-safeguards"], checksums
  }) + "\n";
}
export function verify(dir, control, run, digest, expectedAssets = pins.assets) {
  assert(lstatSync(dir).isDirectory());
  assert.deepEqual(readdirSync(dir).sort(), ["manifest.json", "site"]);
  const data = regular(resolve(dir, "manifest.json"));
  assert.equal(sha(data), digest, "manifest mismatch");
  assert.equal(data.toString(), manifest(dir, control, run, expectedAssets), "artifact mismatch");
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
  const data = manifest(target, control, run);
  writeFileSync(resolve(target, "manifest.json"), data, { flag: "wx" });
  return sha(data);
}
export async function verifyDenials(token, request = fetch) {
  assert(token, "missing staging Pages capability");
  for (const path of denials) {
    const res = await request(root + path, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(20000),
      headers: { Authorization: "Bearer " + token }
    });
    await res.body?.cancel();
    assert([401, 403].includes(res.status), "credential scope denied verification");
  }
}
export async function verifyStagingProject(call, probe = deny, afterRelease = false, expected = pins.pagesBaseline) {
  const p = await call(project);
  assert(p.name === pins.pages && p.production_branch === "main" && !p.source);
  assert.deepEqual([...p.domains].sort(), [alias, stagingHost].sort());
  assert.deepEqual(Object.keys(p.deployment_configs.production.env_vars ?? {}), []);
  const d = p.canonical_deployment;
  assert.match(d.id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  if (afterRelease) {
    assert.notEqual(sha(d.id), expected, "staging Pages did not change");
    assert.equal(d.deployment_trigger?.metadata?.commit_hash, pins.site);
    assert.equal(d.deployment_trigger?.metadata?.branch, "main");
  } else assert.equal(sha(d.id), expected, "staging Pages deployment drift");
  assert(d.latest_stage.status === "success" && d.environment === "production" && !d.is_skipped);
  const url = new URL(d.url);
  assert(url.protocol === "https:" && /^[a-f0-9]+$/.test(url.hostname.split(".")[0]) &&
    url.hostname.split(".").slice(1).join(".") === alias && !url.port && !url.username && !url.password);
  for (const host of [stagingHost, alias, url.hostname]) {
    await probe(host, "/admin/");
    await probe(host, "/admin/service/admin/beach-events");
  }
}
export async function execute(e, { request = fetch, probe = deny, upload, call, expectedBaseline = pins.pagesBaseline } = {}) {
  approval(e, e.DIGEST);
  await verifyDenials(e.STAGING_TOKEN, request);
  const read = call ?? transport("site", e.STAGING_TOKEN, request);
  await verifyStagingProject(read, probe, false, expectedBaseline);
  if (e.MODE === "scope") return "scope";
  assert.equal(e.MODE, "release");
  assert.equal(typeof upload, "function");
  // Existing reviewed release function rechecks the exact project and canonical baseline.
  await releaseSite(read, upload, probe, expectedBaseline);
  await verifyDenials(e.STAGING_TOKEN, request);
  await verifyStagingProject(read, probe, true, expectedBaseline);
  return "release";
}
function uploadPages(token) {
  const cwd = mkdtempSync(resolve(tmpdir(), "abf-site-only-"));
  try {
    execFileSync(process.execPath, [resolve("node_modules/wrangler/bin/wrangler.js"),
      "pages", "deploy", resolve("../site-only-candidate/site"), "--project-name", pins.pages,
      "--branch", "main", "--commit-hash", pins.site, "--no-bundle"], {
      cwd, stdio: "ignore", timeout: 240000,
      env: { HOME: cwd, PATH: process.env.PATH, CI: "true", CLOUDFLARE_ACCOUNT_ID: account,
        CLOUDFLARE_API_TOKEN: token, WRANGLER_SEND_METRICS: "false" }
    });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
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
          "; manifest SHA-256: `" + digest + "`\n\nNo API artifact or release job. Review independently before any protected scope check or release.\n");
      }
    } else {
      assert(["gate", "execute"].includes(op));
      approval(e, e.DIGEST);
      verify("../site-only-candidate", e.GITHUB_SHA, e.GITHUB_RUN_ID, e.DIGEST);
      if (op === "execute") {
        assert.equal(git("ls-remote", "https://github.com/" + repository + ".git", "refs/heads/main").split(/\s+/)[0], e.GITHUB_SHA);
        const result = await execute(e, { upload: () => uploadPages(e.STAGING_TOKEN) });
        console.log(result === "scope" ?
          "Staging Pages GET and fixed production/API denials verified. No writes attempted. Effective write-scope policy still requires independent review." :
          "Staging Pages activation and anonymous denial verified. Independent production/API readback and restricted smoke tests remain required.");
      }
    }
  } catch {
    console.error("Site-only control stopped. If release was attempted, inspect staging history before any action. Do not retry.");
    process.exitCode = 1;
  }
}
