import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { pins, sha } from "./staging-candidate.mjs";
import { approval, assetInventory, dispatch, execute, manifest, verify, verifyDenials, verifyStagingProject } from "./staging-site-only.mjs";
const root = resolve(import.meta.dirname, ".."), filename = "abf-staging-site-only.yml";
const workflow = JSON.parse(readFileSync(resolve(root, ".github/workflows", filename)));
const digest = "a".repeat(64);
const e = {
  GITHUB_REPOSITORY: "sparkelectric21/alabamabeachflag-api", GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_RUN_ATTEMPT: "1", GITHUB_RUN_ID: "42",
  GITHUB_WORKFLOW_REF: "sparkelectric21/alabamabeachflag-api/.github/workflows/" + filename + "@refs/heads/main",
  GITHUB_SHA: "b".repeat(40), SITE_COMMIT: pins.site, MODE: "release",
  CONFIRM: "RELEASE_STAGING_SITE_ONLY", RELEASE_ENABLED: "false", APPROVAL: "site-only/42/" + digest,
  DIGEST: digest, STAGING_TOKEN: "synthetic"
};
const scope = {...e, MODE:"scope", CONFIRM:"VERIFY_STAGING_SITE_SCOPE", APPROVAL:"site-scope/42/"+digest};
function scratch(fn) {
  const dir = mkdtempSync(resolve(tmpdir(), "abf-site-only-test-"));
  try { return fn(dir); } finally { rmSync(dir, { recursive:true, force:true }); }
}
test("site-only workflow is manual, verify-first, not capable of staging API release", () => {
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.equal(workflow.on.workflow_dispatch.inputs.mode.default, "verify");
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.mode.options, ["verify","scope","release"]);
  assert.deepEqual(Object.keys(workflow.jobs), ["build","site"]);
  assert.deepEqual(workflow.permissions, {contents:"read"});
  assert.equal(workflow.concurrency.group, "abf-api-staging-release");
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
  assert.equal(workflow.jobs.site.environment, "abf-site-staging-release");
  assert.deepEqual(workflow.jobs.site.needs, ["build"]);
  assert.match(workflow.jobs.site.if, /inputs.mode == 'scope'.*inputs.mode == 'release'/);
  assert.doesNotMatch(JSON.stringify(workflow.jobs.build), /secrets\.|STAGING_TOKEN|--dry-run|path":"api"/);
  assert.doesNotMatch(JSON.stringify(workflow.jobs.site.steps.slice(0,-1)), /secrets\./);
  assert.equal(workflow.jobs.site.steps.at(-1).env.STAGING_TOKEN, "${{ secrets.ABF_STAGING_SITE_RELEASE_TOKEN }}");
  assert.equal(workflow.jobs.site.steps.find(s=>s.name==="Install pinned Pages CLI only for release").if, "inputs.mode == 'release'");
  assert.doesNotMatch(JSON.stringify(workflow), /API_RELEASE_TOKEN|API_COMMIT|wrangler deploy|workers\/scripts/);
  for(const j of Object.values(workflow.jobs)) for(const s of j.steps) if(s.uses) assert.match(s.uses, /@[a-f0-9]{40}$/);
});
test("rejects fork, branch, rerun, stale approval, wrong source, legacy enablement and mixed mode", () => {
  const safe = {...e, MODE:"verify", CONFIRM:"VERIFY_STAGING_SITE_ONLY"};
  dispatch(safe); assert.throws(()=>approval(safe,digest));
  approval(e,digest); approval(scope,digest);
  for(const [k,v] of Object.entries({GITHUB_REPOSITORY:"fork/repo",GITHUB_REF:"refs/heads/branch",GITHUB_EVENT_NAME:"push",
    GITHUB_WORKFLOW_REF:"other",GITHUB_RUN_ATTEMPT:"2",GITHUB_RUN_ID:"43",GITHUB_SHA:"main",SITE_COMMIT:"main",
    MODE:"production",CONFIRM:"RELEASE_STAGING_ONLY",RELEASE_ENABLED:"true",APPROVAL:"api-only/42/"+digest}))
    assert.throws(()=>approval({...e,[k]:v},digest),undefined,k);
  assert.throws(()=>approval(e,"b".repeat(64)));
  assert.throws(()=>approval({...scope,APPROVAL:e.APPROVAL},digest));
  assert.throws(()=>approval({...e,APPROVAL:scope.APPROVAL},digest));
  assert.throws(()=>approval({...e, RELEASE_ENABLED:undefined},digest));
});
function fixture(dir) {
  const target=resolve(dir,"artifact"), site=resolve(target,"site");
  mkdirSync(resolve(site,"admin"),{recursive:true});
  writeFileSync(resolve(site,"admin/index.html"),"<p>staging fixture</p>");
  writeFileSync(resolve(site,"_headers"),"/admin/*\n Cache-Control: no-store\n");
  const expected=assetInventory(site).digest;
  const data=manifest(target,e.GITHUB_SHA,e.GITHUB_RUN_ID,expected);
  writeFileSync(resolve(target,"manifest.json"),data);
  return {target,site,expected,digest:sha(data)};
}
test("site-only artifact binds exact asset inventory, run and control; immutable production pin differs from fixture",()=>scratch(dir=>{
  const f=fixture(dir);
  verify(f.target,e.GITHUB_SHA,e.GITHUB_RUN_ID,f.digest,f.expected);
  assert.throws(()=>verify(f.target,e.GITHUB_SHA,e.GITHUB_RUN_ID,f.digest));
  assert.throws(()=>verify(f.target,"c".repeat(40),e.GITHUB_RUN_ID,f.digest,f.expected));
  assert.throws(()=>verify(f.target,e.GITHUB_SHA,"43",f.digest,f.expected));
  assert.throws(()=>verify(f.target,e.GITHUB_SHA,e.GITHUB_RUN_ID,digest,f.expected));
  writeFileSync(resolve(f.site,"admin/index.html"),"tampered");
  assert.throws(()=>verify(f.target,e.GITHUB_SHA,e.GITHUB_RUN_ID,f.digest,f.expected));
}));
test("rejects extra assets, Worker bundle, unsupported path, links, and empty directories",()=>scratch(dir=>{
  for(const mode of ["extra","worker","unsupported","symlink","hardlink","empty","manifest"]) {
    const f=fixture(dir);
    if(mode==="extra") writeFileSync(resolve(f.site,"extra.html"),"extra");
    if(mode==="worker") writeFileSync(resolve(f.target,"index.js"),"Worker");
    if(mode==="unsupported") writeFileSync(resolve(f.site,"secret.txt"),"unexpected");
    if(mode==="symlink") symlinkSync(resolve(f.site,"_headers"),resolve(f.site,"other.html"));
    if(mode==="hardlink") linkSync(resolve(f.site,"_headers"),resolve(f.site,"other.html"));
    if(mode==="empty") mkdirSync(resolve(f.site,"empty"));
    if(mode==="manifest") writeFileSync(resolve(f.target,"manifest.json"),"{}");
    assert.throws(()=>verify(f.target,e.GITHUB_SHA,e.GITHUB_RUN_ID,f.digest,f.expected),undefined,mode);
    rmSync(f.target,{recursive:true,force:true});
  }
}));
const oldId="11111111-1111-4111-8111-111111111111", newId="22222222-2222-4222-8222-222222222222";
const siteHost="staging.alabamabeachflag.com", alias=pins.pages+".pages.dev";
const project=id=>({name:pins.pages,production_branch:"main",source:null,domains:[siteHost,alias],
  deployment_configs:{production:{env_vars:{}}},canonical_deployment:{id,url:"https://aabbccdd."+alias,
  latest_stage:{status:"success"},environment:"production",is_skipped:false,
  deployment_trigger:{metadata:{commit_hash:pins.site,branch:"main"}}}});
const denied=async()=>({status:403,body:{cancel:async()=>{}}});
test("scope probes fixed GETs only and rejects 200, redirect, missing, rate limit and server error",async()=>{
  const calls=[];
  await verifyDenials("synthetic",async(url,opts)=>{
    calls.push(new URL(url).pathname);
    assert.equal(opts.method,"GET");assert.equal(opts.redirect,"error");
    assert.equal(opts.headers.Authorization,"Bearer synthetic");
    assert.equal(opts.body,undefined);return denied();
  });
  assert.equal(calls.length,4);
  assert.match(calls[0],/\/pages\/projects\/alabamabeachflag-site$/);
  assert.match(calls[1],/\/alabamabeachflag-api\/deployments$/);
  assert.match(calls[2],/\/alabamabeachflag-ipaws-production\/deployments$/);
  assert.match(calls[3],/\/alabamabeachflag-api-staging\/deployments$/);
  for(const status of [200,302,404,429,500]){
    let n=0;await assert.rejects(verifyDenials("synthetic",async()=>{n++;return {status};}));assert.equal(n,1);
  }
  await assert.rejects(verifyDenials("",async()=>assert.fail("missing credential sent")));
});
test("scope mode validates six protected paths, and cannot call upload",async()=>{
  const calls=[],probes=[];
  const result=await execute(scope,{request:denied,call:async(path)=>{calls.push(path);return project(oldId);},
    probe:async(host,path)=>probes.push([host,path]),upload:()=>assert.fail("scope mode wrote"),expectedBaseline:sha(oldId)});
  assert.equal(result,"scope");
  assert.deepEqual(calls,["/pages/projects/"+pins.pages]);assert.equal(probes.length,6);
  for(const h of [siteHost,alias,"aabbccdd."+alias]) for(const p of ["/admin/","/admin/service/admin/beach-events"]) assert(probes.some(([host,path])=>host===h&&path===p));
});
test("release cannot upload on denied-scope, drift, production project, extra domain, Git integration or Access failure",async()=>{
  for(const p of [project(newId),{...project(oldId),name:"alabamabeachflag-site"},
    {...project(oldId),domains:[siteHost,alias,"alabamabeachflag.com"]},{...project(oldId),source:{type:"github"}}]){
    let writes=0;
    await assert.rejects(execute(e,{request:denied,call:async()=>p,probe:async()=>{},upload:()=>writes++,expectedBaseline:sha(oldId)}));
    assert.equal(writes,0);
  }
  let writes=0;
  await assert.rejects(execute(e,{request:async()=>({status:200}),call:async()=>assert.fail("target read after scope failure"),upload:()=>writes++}));
  await assert.rejects(execute(e,{request:denied,call:async()=>project(oldId),probe:async()=>{throw Error("not protected");},upload:()=>writes++,expectedBaseline:sha(oldId)}));
  assert.equal(writes,0);
});
test("mocked release uploads once, requires new commit and rechecks immutable alias and denials",async()=>{
  let current=oldId,writes=0;const probes=[];let denyCount=0;
  const result=await execute(e,{request:async()=>{denyCount++;return denied();},call:async(path)=>{
    assert.equal(path,"/pages/projects/"+pins.pages);return project(current);
  },probe:async(host,path)=>probes.push([host,path]),upload:()=>{writes++;current=newId;},expectedBaseline:sha(oldId)});
  assert.equal(result,"release");assert.equal(writes,1);assert.equal(denyCount,8);
  assert(probes.some(([host,path])=>host==="aabbccdd."+alias&&path==="/admin/service/admin/beach-events"));
});
test("post-release uncertainty rejects result without retrying upload",async()=>{
  let writes=0,current=oldId;
  await assert.rejects(execute(e,{request:denied,call:async()=>{const p=project(current);if(current===newId)p.canonical_deployment.deployment_trigger.metadata.commit_hash="wrong";return p;},
    probe:async()=>{},upload:()=>{writes++;current=newId;},expectedBaseline:sha(oldId)}));
  assert.equal(writes,1);
});
test("governance rejects mutated site-only workflow or unexpected workflow",()=>scratch(dir=>{
  cpSync(resolve(root,".github/workflows"),dir,{recursive:true});
  const run=()=>spawnSync(process.execPath,[resolve(root,"scripts/validate-production-release-governance.mjs"),"--workflow-dir="+dir]).status;
  assert.equal(run(),0);
  const p=resolve(dir,filename),old=readFileSync(p);
  writeFileSync(p,old.toString().replace("workflow_dispatch","push"));assert.notEqual(run(),0);
  writeFileSync(p,old);writeFileSync(resolve(dir,"evil.yml"),"on: push");assert.notEqual(run(),0);
}));
