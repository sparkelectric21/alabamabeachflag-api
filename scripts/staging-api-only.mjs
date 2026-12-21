import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pins, sha, source, config } from "./staging-candidate.mjs";
import { releaseApi, transport } from "./release-staging-candidate.mjs";

const repository = "sparkelectric21/alabamabeachflag-api";
const workflow = ".github/workflows/abf-staging-api-only.yml";
const root = "https://api.cloudflare.com/client/v4/accounts/f4e7da9b02077b67a28c51909f7e742d";
const names = ["index.js", "index.js.map"];
const denials = [
  "/workers/scripts/alabamabeachflag-api/deployments",
  "/workers/scripts/alabamabeachflag-ipaws-production/deployments",
  "/pages/projects/alabamabeachflag-site-staging"
];
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
export function dispatch(e) {
  assert.equal(e.GITHUB_REPOSITORY, repository);
  assert.equal(e.GITHUB_REF, "refs/heads/main");
  assert.equal(e.GITHUB_WORKFLOW_REF, repository + "/" + workflow + "@refs/heads/main");
  assert.equal(e.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(e.GITHUB_RUN_ATTEMPT, "1");
  assert.match(e.GITHUB_RUN_ID ?? "", /^[1-9]\d*$/);
  assert.match(e.GITHUB_SHA ?? "", /^[a-f0-9]{40}$/);
  assert.equal(e.API_COMMIT, pins.api);
  assert(["verify", "release"].includes(e.MODE));
  assert.equal(e.CONFIRM, e.MODE === "verify" ? "VERIFY_STAGING_API_ONLY" : "RELEASE_STAGING_API_ONLY");
}
export function approval(e, digest) {
  dispatch(e);
  assert.equal(e.MODE, "release");
  assert.equal(e.RELEASE_ENABLED, "false", "legacy staging pilot must stay disabled");
  assert.match(digest ?? "", /^[a-f0-9]{64}$/);
  assert.equal(e.APPROVAL, ["api-only", e.GITHUB_RUN_ID, digest].join("/"), "missing exact API-only approval");
}
function regular(path) {
  const f = lstatSync(path);
  assert(f.isFile() && f.nlink === 1 && f.size > 0, "nonempty unlinked regular file required");
  return readFileSync(path);
}
function readBundle(dir, sealed) {
  assert(lstatSync(dir).isDirectory());
  assert.deepEqual(readdirSync(dir).sort(), sealed ? [...names, "manifest.json"].sort() : names);
  return Object.fromEntries(names.map(name => [name, regular(resolve(dir, name))]));
}
function manifest(files, control, run) {
  return JSON.stringify({
    schema: "abf-staging-api-only-v1", control, run, api: pins.api, apiTree: pins.apiTree,
    config: pins.config, workerBaseline: pins.workerBaseline, worker: pins.worker,
    checks: ["api-check", "ipaws-types", "governance", "staging-dry-run"],
    files: Object.fromEntries(names.map(name => [name, sha(files[name])]))
  }) + "\n";
}
export function pack(bundle, target, control, run) {
  assert(lstatSync(bundle).isDirectory());
  const files = Object.fromEntries(names.map(name => [name, regular(resolve(bundle, name))]));
  mkdirSync(target);
  for (const name of names) writeFileSync(resolve(target, name), files[name], { flag: "wx" });
  const data = manifest(readBundle(target, false), control, run);
  writeFileSync(resolve(target, "manifest.json"), data, { flag: "wx" });
  return sha(data);
}
export function verify(dir, control, run, digest) {
  const files = readBundle(dir, true);
  const data = regular(resolve(dir, "manifest.json"));
  assert.equal(sha(data), digest, "manifest mismatch");
  assert.equal(data.toString(), manifest(files, control, run), "artifact mismatch");
  return name => { assert(names.includes(name)); return files[name]; };
}
export async function verifyDenials(token, request = fetch) {
  assert(token, "missing staging capability");
  for (const path of denials) {
    const res = await request(root + path, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(20000),
      headers: { Authorization: "Bearer " + token }
    });
    await res.body?.cancel();
    assert([401, 403].includes(res.status), "credential is not isolated to staging API");
  }
}
if (import.meta.main) {
  const e = process.env;
  const op = process.argv[2];
  try {
    dispatch(e);
    assert.equal(git("rev-parse", "HEAD"), e.GITHUB_SHA);
    assert.equal(git("rev-parse", "origin/main"), e.GITHUB_SHA);
    const cfg = config("wrangler.staging.jsonc");
    if (op === "sources" || op === "pack") {
      source("../api", "api");
      if (op === "pack") {
        const digest = pack("../bundle", "../api-only-candidate", e.GITHUB_SHA, e.GITHUB_RUN_ID);
        appendFileSync(e.GITHUB_OUTPUT, "digest=" + digest + "\n");
        appendFileSync(e.GITHUB_STEP_SUMMARY,
          "### Verified API-only staging artifact\n\nRun " + e.GITHUB_RUN_ID + "; manifest SHA-256: `" + digest +
          "`\n\nReview the artifact independently before approving deployment. No dashboard release job exists.\n");
      }
    } else {
      assert(["gate", "release"].includes(op));
      approval(e, e.DIGEST);
      const files = verify("../api-only-candidate", e.GITHUB_SHA, e.GITHUB_RUN_ID, e.DIGEST);
      if (op === "release") {
        assert.equal(git("ls-remote", "https://github.com/" + repository + ".git", "refs/heads/main").split(/\s+/)[0], e.GITHUB_SHA);
        await verifyDenials(e.STAGING_TOKEN);
        await releaseApi(transport("api", e.STAGING_TOKEN), cfg, files);
        console.log("Staging API activation and anonymous denial verified; restricted smoke tests remain required.");
      }
    }
  } catch {
    // Never log error details, tokens, or unauthorized response bodies.
    console.error("API-only control stopped. If release was attempted, inspect staging history before any action. Do not retry.");
    process.exitCode = 1;
  }
}
