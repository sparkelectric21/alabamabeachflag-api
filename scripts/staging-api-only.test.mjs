import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync, linkSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { pins } from "./staging-candidate.mjs";
import { approval, dispatch, pack, verify, verifyDenials } from "./staging-api-only.mjs";
const root = resolve(import.meta.dirname, "..");
const filename = "abf-staging-api-only.yml";
const workflow = JSON.parse(readFileSync(resolve(root, ".github/workflows", filename)));
const digest = "a".repeat(64);
const e = {
  GITHUB_REPOSITORY: "sparkelectric21/alabamabeachflag-api", GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_RUN_ATTEMPT: "1", GITHUB_RUN_ID: "42",
  GITHUB_WORKFLOW_REF: "sparkelectric21/alabamabeachflag-api/.github/workflows/" + filename + "@refs/heads/main",
  GITHUB_SHA: "b".repeat(40), API_COMMIT: pins.api, MODE: "release",
  CONFIRM: "RELEASE_STAGING_API_ONLY", RELEASE_ENABLED: "false", APPROVAL: "api-only/42/" + digest
};
function scratch(fn) {
  const dir = mkdtempSync(resolve(tmpdir(), "abf-api-only-test-"));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
test("only manual main API-only release is possible, and verify is the default", () => {
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.equal(workflow.on.workflow_dispatch.inputs.mode.default, "verify");
  assert.deepEqual(Object.keys(workflow.jobs), ["build", "api"]);
  assert.deepEqual(workflow.permissions, {contents:"read"});
  assert.equal(workflow.concurrency.group, "abf-api-staging-release");
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
  assert.equal(workflow.jobs.api.environment, "abf-api-staging-release");
  assert.match(workflow.jobs.api.if, /inputs.mode == 'release'/);
  assert.doesNotMatch(JSON.stringify(workflow.jobs.build), /secrets\.|STAGING_TOKEN/);
  assert.doesNotMatch(JSON.stringify(workflow.jobs.api.steps.slice(0,-1)), /secrets\./);
  assert.equal(workflow.jobs.api.steps.at(-1).env.STAGING_TOKEN, "${{ secrets.ABF_STAGING_API_RELEASE_TOKEN }}");
  assert.doesNotMatch(JSON.stringify(workflow), /SITE_COMMIT|SITE_RELEASE_TOKEN|pages deploy|abf-site-staging-release/);
  assert.match(workflow.jobs.build.steps.find(s=>s.name==="Build staging Worker offline").run, /--dry-run/);
  for (const job of Object.values(workflow.jobs)) for (const step of job.steps) if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
  const safe={...e,MODE:"verify",CONFIRM:"VERIFY_STAGING_API_ONLY"};
  dispatch(safe); assert.throws(()=>approval(safe,digest)); approval(e,digest);
});
test("rejects forks, stale approvals, legacy enablement, wrong digest, rerun and combined confirmation", () => {
  for (const [k,v] of Object.entries({
    GITHUB_REPOSITORY:"fork/repo",GITHUB_REF:"refs/heads/branch",GITHUB_EVENT_NAME:"push",
    GITHUB_WORKFLOW_REF:"other",GITHUB_RUN_ATTEMPT:"2",GITHUB_RUN_ID:"43",GITHUB_SHA:"main",
    API_COMMIT:"main",MODE:"production",CONFIRM:"RELEASE_STAGING_ONLY",
    RELEASE_ENABLED:"true",APPROVAL:"api/42/"+digest
  })) assert.throws(()=>approval({...e,[k]:v},digest),undefined,k);
  assert.throws(()=>approval(e,"b".repeat(64)));
  assert.throws(()=>approval({...e,RELEASE_ENABLED:undefined},digest));
});
test("bundle seals only exact API files and binds run, control, and immutable source", () => scratch(dir=>{
  const b=resolve(dir,"bundle"),a=resolve(dir,"artifact");
  mkdirSync(b);
  writeFileSync(resolve(b,"index.js"),"fixture");
  writeFileSync(resolve(b,"index.js.map"),"map");
  const d=pack(b,a,e.GITHUB_SHA,e.GITHUB_RUN_ID);
  const get=verify(a,e.GITHUB_SHA,e.GITHUB_RUN_ID,d);
  assert.equal(get("index.js").toString(),"fixture");
  assert.throws(()=>get("pages.html"));
  assert.throws(()=>verify(a,"c".repeat(40),e.GITHUB_RUN_ID,d));
  assert.throws(()=>verify(a,e.GITHUB_SHA,"43",d));
  assert.throws(()=>verify(a,e.GITHUB_SHA,e.GITHUB_RUN_ID,digest));
  writeFileSync(resolve(a,"index.js"),"tampered");
  assert.throws(()=>verify(a,e.GITHUB_SHA,e.GITHUB_RUN_ID,d));
}));
test("artifact rejects extra files, symlinks, hardlinks, and modified manifest", () => scratch(dir=>{
  const b=resolve(dir,"bundle");mkdirSync(b);
  writeFileSync(resolve(b,"index.js"),"fixture");writeFileSync(resolve(b,"index.js.map"),"map");
  for (const mode of ["extra","symlink","hardlink","manifest"]) {
    const a=resolve(dir,mode),d=pack(b,a,e.GITHUB_SHA,e.GITHUB_RUN_ID);
    if(mode==="extra") writeFileSync(resolve(a,"pages.html"),"unexpected");
    else if(mode==="manifest") writeFileSync(resolve(a,"manifest.json"),"{}");
    else {
      rmSync(resolve(a,"index.js"));
      (mode==="symlink"?symlinkSync:linkSync)(resolve(b,"index.js"),resolve(a,"index.js"));
    }
    assert.throws(()=>verify(a,e.GITHUB_SHA,e.GITHUB_RUN_ID,d),undefined,mode);
    rmSync(a,{recursive:true,force:true});
  }
}));
test("scope probe performs only fixed GETs and stops when denial is unverified", async()=>{
  const calls=[];
  await verifyDenials("synthetic",async(url,opt)=>{
    calls.push(new URL(url).pathname);
    assert.equal(opt.method,"GET");assert.equal(opt.redirect,"error");
    assert.equal(opt.headers.Authorization,"Bearer synthetic");
    assert.equal(opt.body,undefined);
    return {status:403,body:{cancel:async()=>{}}};
  });
  assert.equal(calls.length,3);
  assert.match(calls[0],/\/alabamabeachflag-api\/deployments$/);
  assert.match(calls[1],/\/alabamabeachflag-ipaws-production\/deployments$/);
  assert.match(calls[2],/\/pages\/projects\/alabamabeachflag-site-staging$/);
  for(const status of [200,302,404,429,500]){
    let n=0;await assert.rejects(verifyDenials("synthetic",async()=>{n++;return {status};}));assert.equal(n,1);
  }
  await assert.rejects(verifyDenials("",async()=>assert.fail("missing credential sent")));
});
test("governance rejects changed dedicated workflow or unexpected workflow",()=>scratch(dir=>{
  cpSync(resolve(root,".github/workflows"),dir,{recursive:true});
  const run=()=>spawnSync(process.execPath,[resolve(root,"scripts/validate-production-release-governance.mjs"),"--workflow-dir="+dir]).status;
  assert.equal(run(),0);
  const p=resolve(dir,filename),old=readFileSync(p);
  writeFileSync(p,old.toString().replace("workflow_dispatch","push"));assert.notEqual(run(),0);
  writeFileSync(p,old);writeFileSync(resolve(dir,"other.yml"),"on: push");assert.notEqual(run(),0);
}));
