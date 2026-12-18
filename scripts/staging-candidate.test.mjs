import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pins, sha, approval, config, dispatch, manifest, verify } from "./staging-candidate.mjs";
import { transport, releaseApi, releaseSite, deny } from "./release-staging-candidate.mjs";

const root = resolve(import.meta.dirname, "..");
const cfg = config(resolve(root, "wrangler.staging.jsonc"));
const filename = "abf-staging-candidate.yml";
const workflow = JSON.parse(readFileSync(resolve(root, ".github/workflows", filename)));
const digest = "f".repeat(64);
const env = {
  GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REPOSITORY: "sparkelectric21/alabamabeachflag-api", GITHUB_RUN_ID: "72",
  GITHUB_WORKFLOW_REF: "sparkelectric21/alabamabeachflag-api/.github/workflows/" + filename + "@refs/heads/main",
  GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: "e".repeat(40), API_COMMIT: pins.api, SITE_COMMIT: pins.site,
  MODE: "release", CONFIRM: "RELEASE_STAGING_ONLY", APPROVAL: "api/72/" + digest
};
function scratch(fn) {
  const dir = mkdtempSync(resolve(tmpdir(), "abf-candidate-"));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("manual verification is the default and cannot release", () => {
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.equal(workflow.on.workflow_dispatch.inputs.mode.default, "verify");
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
  const safe = { ...env, MODE: "verify", CONFIRM: "VERIFY_STAGING" };
  dispatch(safe);
  assert.throws(() => approval(safe, "api", digest));
  approval(env, "api", digest);
  for (const [key, value] of Object.entries({
    GITHUB_REPOSITORY: "fork/other", GITHUB_REF: "refs/heads/other", GITHUB_WORKFLOW_REF: "other",
    GITHUB_RUN_ATTEMPT: "2", GITHUB_RUN_ID: "99", GITHUB_EVENT_NAME: "push", APPROVAL: "", API_COMMIT: "main",
    SITE_COMMIT: pins.api, CONFIRM: "yes", MODE: "production"
  })) assert.throws(() => approval({ ...env, [key]: value }, "api", digest), undefined, key);
  assert.throws(() => approval(env, "site", digest));
  assert.throws(() => approval(env, "api", "0".repeat(64)));
});
test("credentials are isolated to the final step in each protected job", () => {
  assert.doesNotMatch(JSON.stringify(workflow.jobs.build), /secrets\.|STAGING_TOKEN/);
  for (const [name,job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps) if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}$/);
    if (name === "build") continue;
    assert.equal(job.environment, "abf-" + name + "-staging-release");
    assert.doesNotMatch(JSON.stringify(job.steps.slice(0,-1)), /secrets\./);
    assert.match(job.steps.at(-1).env.STAGING_TOKEN, new RegExp("ABF_STAGING_" + name.toUpperCase() + "_RELEASE_TOKEN"));
    assert.match(job.if, /inputs.mode == 'release'/);
  }
  assert.deepEqual(workflow.jobs.site.needs, ["build","api"]);
});
test("governance rejects changed triggers, environments, pins, or missing release files", () => scratch(dir => {
  cpSync(resolve(root, ".github/workflows"), dir, { recursive: true });
  const run = () => spawnSync(process.execPath, [resolve(root, "scripts/validate-production-release-governance.mjs"), "--workflow-dir=" + dir]);
  assert.equal(run().status, 0);
  for (const change of [x => x.on.push = {}, x => x.jobs.api.environment = "production",
    x => x.jobs.build.steps[0].with.ref = "main", x => x.jobs.site.steps.at(-1).run = "exit 0"]) {
    const copy = structuredClone(workflow);
    change(copy);
    writeFileSync(resolve(dir, filename), JSON.stringify(copy, null, 2) + "\n");
    assert.equal(run().status, 1);
  }
  rmSync(resolve(dir,filename));
  assert.equal(run().status, 1);
}));
test("tampered config, missing site files, symlinks and substituted manifest fail closed", () => scratch(dir => {
  writeFileSync(resolve(dir,"manifest.json"),"bad");
  assert.throws(() => config(resolve(dir,"manifest.json")), /config/);
  assert.throws(() => verify(dir, env.GITHUB_SHA, digest), /manifest mismatch/);
  mkdirSync(resolve(dir,"api"));
  for (const name of ["index.js","index.js.map"]) writeFileSync(resolve(dir,"api",name),"fixture");
  assert.throws(() => manifest(dir,env.GITHUB_SHA), /inventory/);
  symlinkSync(resolve(dir,"api"),resolve(dir,"site"));
  assert.throws(() => manifest(dir,env.GITHUB_SHA), /links/);
}));
test("refuses production and unexpected endpoints without making a request", async () => {
  let sent = 0;
  for (const target of ["api","site"]) {
    const call = transport(target, "fixture", async () => { sent++; });
    for (const path of ["/workers/scripts/alabamabeachflag-api/deployments", "/pages/projects/alabamabeachflag-site",
      "/workers/scripts/" + pins.worker + "/versions/../../production", "/access/apps", "/workers/scripts/" + pins.worker + "/secrets"])
      await assert.rejects(call(path), /endpoint/);
  }
  assert.equal(sent,0);
});
test("anonymous success, missing route and unrelated redirects are not denials", async () => {
  const probe = (status,location) => deny("fixture.invalid","/admin/",async () => new Response(null,{status,headers:{location}}));
  for (const status of [401,403]) await probe(status,"");
  await probe(302,"https://fixture.cloudflareaccess.com/cdn-cgi/access/login/fixture");
  for (const status of [200,404,500,302]) await assert.rejects(probe(status,"https://example.org/"));
});

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12,"0");
function version(n) {
  return { id:id(n), metadata:{has_preview:false}, resources:{
    script_runtime:{ migration_tag:cfg.migrations.at(-1).tag, compatibility_date:cfg.compatibility_date, compatibility_flags:cfg.compatibility_flags },
    script:{ etag:sha(String(n)), handlers:["fetch","scheduled"] },
    bindings:[
      ...Object.entries(cfg.vars).map(([name,text]) => ({name,text,type:"plain_text"})),
      ...["ACCESS_ROUTINE_EVENT_SERVICE_TOKENS","SYNTHETIC_A","SYNTHETIC_B"].map(name=>({name,type:"secret_text"})),
      {name:"BEACH_DATA",type:"kv_namespace",namespace_id:cfg.kv_namespaces[0].id},
      {name:"HISTORICAL_DATA",type:"d1",database_id:cfg.d1_databases[0].database_id},
      ...cfg.durable_objects.bindings.map(b=>({name:b.name,class_name:b.class_name,namespace_id:sha(b.name),type:"durable_object_namespace"}))
    ] } };
}
const noNetwork = async () => {};
function mockWorker() {
  const state = { current:1, latest:1, writes:[], schedules:[], old:version(1), next:version(2) };
  const call = async (url,body) => {
    const path = url.slice(("/workers/scripts/" + pins.worker).length);
    if (body) {
      state.writes.push(path);
      if (path === "/versions?bindings_inherit=strict") {
        const m = JSON.parse(body.get("metadata"));
        assert(m.bindings.every(x => x.type === "inherit" && Object.keys(x).length === 2));
        assert(!m.migrations && body.has("index.js") && body.has("index.js.map"));
        state.latest = state.drift ? 3 : 2;
        return {id:id(2)};
      }
      assert.equal(path,"/deployments");
      assert.deepEqual(body.versions,[{version_id:id(2),percentage:100}]);
      if (!state.stuck) state.current = 2;
      return {};
    }
    if (path === "/deployments") return {deployments:[{id:id(8),versions:[{version_id:id(state.current),percentage:100}]}]};
    if (path === "/versions") return {items:[{id:id(state.latest)}]};
    if (path === "/schedules") return {schedules:state.schedules};
    if (path === "/subdomain") return {enabled:true,previews_enabled:false};
    if (path === "/versions/" + id(1)) return state.old;
    if (path === "/versions/" + id(2)) return state.next;
    throw Error("unexpected call");
  };
  state.run = () => releaseApi(call,cfg,()=>"fixture",noNetwork,sha(id(8)+"/"+id(1)));
  return state;
}
test("simulated staging activation requires exact version readback", async () => {
  const s = mockWorker(); await s.run();
  assert.deepEqual(s.writes,["/versions?bindings_inherit=strict","/deployments"]);
});
test("deployment drift, active schedules, storage mismatch or preview stop before upload", async () => {
  for (const change of [s=>s.current=3,s=>s.latest=2,s=>s.schedules.push("*"),s=>s.old.metadata.has_preview=true,
    s=>s.old.resources.bindings.find(b=>b.name==="HISTORICAL_DATA").database_id="wrong",
    s=>s.old.resources.bindings.find(b=>b.name==="STAGING_EXTERNAL_EMAIL_ENABLED").text="true"]) {
    const s = mockWorker(); change(s); await assert.rejects(s.run()); assert.equal(s.writes.length,0);
  }
});
test("no activation on namespace, migration, secret or latest-version drift", async () => {
  for (const change of [s=>s.drift=true,s=>s.next.resources.bindings.pop(),
    s=>s.next.resources.bindings.at(-1).namespace_id="other",
    s=>s.next.resources.bindings.find(b=>b.name==="SYNTHETIC_A").name="changed",
    s=>s.next.resources.script_runtime.migration_tag="v3"]) {
    const s=mockWorker(); change(s); await assert.rejects(s.run()); assert.equal(s.writes.length,1);
  }
});
test("uncertain activation is never retried", async () => {
  const s=mockWorker(); s.stuck=true; await assert.rejects(s.run(), /activation/); assert.equal(s.writes.length,2);
});
test("Pages requires the separate staging project, matching deployment and exact commit readback", async () => {
  for (const mode of ["ok","wrong_project","wrong_commit","wrong_baseline","extra_domain"]) {
    let uploads=0;
    const project = async () => ({
      name:mode==="wrong_project"?"production":pins.pages, production_branch:"main",
      domains:[pins.pages+".pages.dev","staging.alabamabeachflag.com",...(mode==="extra_domain"?["other"]:[])],
      deployment_configs:{production:{}},canonical_deployment:{id:id(uploads+1),url:"https://abcd1234."+pins.pages+".pages.dev",
        latest_stage:{status:"success"},environment:"production",
        deployment_trigger:{metadata:{branch:"main",commit_hash:mode==="wrong_commit"?"other":pins.site}}}
    });
    const run=releaseSite(project,()=>{uploads++;},noNetwork,sha(id(mode==="wrong_baseline"?9:1)));
    if(mode==="ok") await run; else await assert.rejects(run);
    assert.equal(uploads,["ok","wrong_commit"].includes(mode)?1:0);
  }
});
