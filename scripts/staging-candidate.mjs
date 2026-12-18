import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const pins = {
  api: "e22bdb61fae04656ebfcdfbc8100b174bc8d9409",
  apiTree: "6a65d4588f8b63f38ceb3f8aea13992295271d87",
  site: "be2504133d2c80ba3fa04d2e44d889700daf0e3f",
  siteTree: "389977332f7efb7003fae90b970ff399c54dc7c7",
  config: "effce69bf0195d8e27f90b9c6a4a18bedea40106bc9f462fb9b3edae1b5fbb44",
  assets: "7dbd846b88474609fa95bee4e0bcbf4b19a279e8e8a3d8c25ebe09ed928c70d2",
  workerBaseline: "6d4eef66f76a067b47516ff03658f0df4bf434853f49ec2a1bb3095cf36e0252",
  pagesBaseline: "d72eb55aa194e6e771083a20f3029369feed5246d159832e78097ee39e49bb81",
  worker: "alabamabeachflag-api-staging",
  pages: "alabamabeachflag-site-staging",
};
export const sha = value => createHash("sha256").update(value).digest("hex");
const repository = "sparkelectric21/alabamabeachflag-api";
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

export function dispatch(e) {
  assert.equal(e.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(e.GITHUB_REPOSITORY, repository);
  assert.equal(e.GITHUB_REF, "refs/heads/main");
  assert.equal(e.GITHUB_WORKFLOW_REF, repository + "/.github/workflows/abf-staging-candidate.yml@refs/heads/main");
  assert.equal(e.GITHUB_RUN_ATTEMPT, "1");
  assert.match(e.GITHUB_RUN_ID ?? "", /^[1-9]\d*$/);
  assert.match(e.GITHUB_SHA ?? "", /^[a-f0-9]{40}$/);
  assert.equal(e.API_COMMIT, pins.api);
  assert.equal(e.SITE_COMMIT, pins.site);
  assert(["verify", "release"].includes(e.MODE));
  assert.equal(e.CONFIRM, e.MODE === "verify" ? "VERIFY_STAGING" : "RELEASE_STAGING_ONLY");
}
export function approval(e, target, digest) {
  dispatch(e);
  assert.equal(e.MODE, "release");
  assert(["api", "site"].includes(target));
  assert.match(digest ?? "", /^[a-f0-9]{64}$/);
  assert.equal(e.APPROVAL, [target, e.GITHUB_RUN_ID, digest].join("/"), "missing exact staging approval");
}
export function config(path) {
  const file = readFileSync(path);
  assert.equal(sha(file), pins.config, "unreviewed staging config");
  return JSON.parse(file.toString().replace(/^\s*\/\/.*$/gm, ""));
}
export function source(dir, key) {
  assert(["api", "site"].includes(key));
  assert.equal(git(dir, "rev-parse", "HEAD"), pins[key]);
  assert.equal(git(dir, "rev-parse", "HEAD^{tree}"), pins[key + "Tree"]);
  assert.equal(git(dir, "status", "--porcelain", "--untracked-files=no"), "");
  if (key === "api") config(resolve(dir, "wrangler.staging.jsonc"));
}
function files(dir, prefix = "") {
  assert(lstatSync(dir).isDirectory());
  return readdirSync(dir).flatMap(name => {
    assert(/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(name), "unsafe asset name");
    const path = resolve(dir, name), stat = lstatSync(path);
    if (stat.isDirectory()) return files(path, prefix + name + "/");
    assert(stat.isFile() && stat.nlink === 1, "links and special files forbidden");
    return [prefix + name];
  }).sort();
}
function regular(path) {
  assert(lstatSync(path).isFile(), "regular file required");
  return readFileSync(path);
}
export function pack(site, bundle, target) {
  mkdirSync(target);
  const copy = (from, to) => {
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, regular(from), { flag: "wx" });
  };
  for (const name of ["index.js", "index.js.map"]) copy(resolve(bundle, name), resolve(target, "api", name));
  for (const file of git(site, "ls-files", "-z").split("\0")) {
    if (/^(admin\/[\w/-]+\.(css|js|html)|resources\/[\w/-]+\.html|[a-z0-9-]+\.(png|html|css|js)|_headers)$/.test(file))
      copy(resolve(site, file), resolve(target, "site", file));
  }
}
export function manifest(dir, control) {
  const names = files(dir).filter(x => x !== "manifest.json");
  const assets = [], checksums = {};
  for (const file of names) {
    const bytes = regular(resolve(dir, file));
    assert(bytes.length);
    checksums[file] = sha(bytes);
    if (file.startsWith("site/")) {
      const blob = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
      assets.push([file.slice(5), blob]);
    }
  }
  assert.deepEqual(names.filter(f => !f.startsWith("site/")), ["api/index.js", "api/index.js.map"]);
  assert.equal(sha(JSON.stringify(assets)), pins.assets, "site inventory or bytes changed");
  return JSON.stringify({ pins, control, checks: ["api-check", "ipaws-types", "governance", "site-check", "staging-dry-run"], checksums }) + "\n";
}
export function verify(dir, control, digest) {
  const data = regular(resolve(dir, "manifest.json"));
  assert.equal(sha(data), digest, "manifest mismatch");
  assert.equal(data.toString(), manifest(dir, control), "artifact mismatch");
}

if (import.meta.main) {
  const e = process.env;
  dispatch(e);
  assert.equal(git(".", "rev-parse", "HEAD"), e.GITHUB_SHA);
  assert.equal(git(".", "rev-parse", "origin/main"), e.GITHUB_SHA);
  config("wrangler.staging.jsonc");
  const op = process.argv[2];
  if (op === "sources" || op === "pack") {
    source("../api", "api");
    source("../site", "site");
    if (op === "pack") {
      pack("../site", "../bundle", "../candidate");
      const data = manifest("../candidate", e.GITHUB_SHA);
      writeFileSync("../candidate/manifest.json", data, { flag: "wx" });
      appendFileSync(e.GITHUB_OUTPUT, "digest=" + sha(data) + "\n");
      appendFileSync(e.GITHUB_STEP_SUMMARY, "### Verified staging bundle\n\nManifest SHA-256 \x60" + sha(data) +
        "\x60\n\nReview the artifact before authorizing either stage. Run " + e.GITHUB_RUN_ID + ".\n");
    }
  } else {
    approval(e, op, e.DIGEST);
    verify("../candidate", e.GITHUB_SHA, e.DIGEST);
  }
}
