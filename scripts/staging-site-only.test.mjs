import { test } from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { pins, sha } from "./staging-candidate.mjs";
import { approval, assetInventory, dispatch, execute, generateBundle, manifest, transport, verify, verifyDenials, worker } from "./staging-site-only.mjs";

const root = resolve(import.meta.dirname, ".."), filename = "abf-staging-site-only.yml";
const workflow = JSON.parse(readFileSync(resolve(root, ".github/workflows", filename)));
const digest = "a".repeat(64), oldEtag = "1".repeat(64), newEtag = "2".repeat(64);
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
  const dir = mkdtempSync(resolve(tmpdir(), "abf-dashboard-worker-test-"));
  return Promise.resolve().then(()=>fn(dir)).finally(()=>rmSync(dir,{recursive:true,force:true}));
}
test("workflow is protected, manual, verify-first, no API or Pages deployment job", () => {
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
  assert.equal(workflow.jobs.site.steps.at(-1).env.STAGING_TOKEN, "${{ secrets.ABF_STAGING_DASHBOARD_WORKER_TOKEN }}");
  assert.doesNotMatch(JSON.stringify(workflow), /API_RELEASE_TOKEN|API_COMMIT|wrangler deploy|pages deploy|ABF_STAGING_SITE_RELEASE_TOKEN|npm ci/);
  for(const j of Object.values(workflow.jobs)) for(const s of j.steps) if(s.uses) assert.match(s.uses, /@[a-f0-9]{40}$/);
});
test("rejects fork, branch, rerun, stale approval, wrong source, legacy enablement and mixed mode", () => {
  const safe = {...e, MODE:"verify", CONFIRM:"VERIFY_STAGING_SITE_ONLY"};
  dispatch(safe); assert.throws(()=>approval(safe,digest)); approval(e,digest); approval(scope,digest);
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
  mkdirSync(resolve(site,"admin/events"),{recursive:true});
  writeFileSync(resolve(site,"admin/index.html"),"<p>staging fixture</p>");
  writeFileSync(resolve(site,"admin/events/index.html"),"<meta charset=utf-8>events");
  writeFileSync(resolve(site,"admin/events/core.js"),"export const a='safe';");
  writeFileSync(resolve(site,"admin/events/events.css"),"body{color:black}");
  writeFileSync(resolve(site,"_headers"),"/admin/*\n Cache-Control: no-store\n");
  writeFileSync(resolve(site,"index.html"),"<p>public page should not be served</p>");
  writeFileSync(resolve(target,"index.js"),generateBundle(site));
  const expected=assetInventory(site).digest;
  const data=manifest(target,e.GITHUB_SHA,e.GITHUB_RUN_ID,expected);
  writeFileSync(resolve(target,"manifest.json"),data);
  return {target,site,expected,digest:sha(data)};
}
test("artifact binds source, run, control, exact assets and deterministic module",()=>scratch(dir=>{
  const f=fixture(dir);
  assert.deepEqual(verify(f.target,e.GITHUB_SHA,e.GITHUB_RUN_ID,f.digest,f.expected),readFileSync(resolve(f.target,"index.js")));
  assert.throws(()=>verify(f.target,e.GITHUB_SHA,e.GITHUB_RUN_ID,f.digest));
  assert.throws(()=>verify(f.target,"c".repeat(40),e.GITHUB_RUN_ID,f.digest,f.expected));
  assert.throws(()=>verify(f.target,e.GITHUB_SHA,"43",f.digest,f.expected));
  assert.throws(()=>verify(f.target,e.GITHUB_SHA,e.GITHUB_RUN_ID,digest,f.expected));
  writeFileSync(resolve(f.site,"admin/index.html"),"tampered");
  assert.throws(()=>verify(f.target,e.GITHUB_SHA,e.GITHUB_RUN_ID,f.digest,f.expected));
}));
test("rejects extra assets, tampered module, unsupported paths, links, empty directories and manifest tampering",()=>scratch(dir=>{
  for(const mode of ["extra","worker","unsupported","symlink","hardlink","empty","manifest","bundle","api"]) {
    const f=fixture(dir);
    if(mode==="extra") writeFileSync(resolve(f.site,"extra.html"),"extra");
    if(mode==="worker") writeFileSync(resolve(f.target,"api.js"),"Worker");
    if(mode==="unsupported") writeFileSync(resolve(f.site,"secret.txt"),"unexpected");
    if(mode==="symlink") symlinkSync(resolve(f.site,"_headers"),resolve(f.site,"other.html"));
    if(mode==="hardlink") linkSync(resolve(f.site,"_headers"),resolve(f.site,"other.html"));
    if(mode==="empty") mkdirSync(resolve(f.site,"empty"));
    if(mode==="manifest") writeFileSync(resolve(f.target,"manifest.json"),"{}");
    if(mode==="bundle") writeFileSync(resolve(f.target,"index.js"),"export default {}");
    if(mode==="api") {mkdirSync(resolve(f.site,"admin/service"));writeFileSync(resolve(f.site,"admin/service/index.html"),"API");assert.throws(()=>generateBundle(f.site));}
    assert.throws(()=>verify(f.target,e.GITHUB_SHA,e.GITHUB_RUN_ID,f.digest,f.expected),undefined,mode);
    rmSync(f.target,{recursive:true,force:true});
  }
}));
test("generated Worker serves exact bytes, GET and HEAD only, protected headers, correct directory redirects, no egress",()=>scratch(async dir=>{
  const f=fixture(dir); const code=generateBundle(f.site);
  const {default:w}=await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));
  const site="https://staging.alabamabeachflag.com";
  const get=(p,opts)=>w.fetch(new Request(site+p,opts));
  const saved=globalThis.fetch;globalThis.fetch=()=>assert.fail("unexpected network");
  try {
    for(const path of ["/admin/index.html","/admin/events/index.html","/admin/events/core.js","/admin/events/events.css"]) {
      const r=await get(path+"?v=2"); assert.equal(r.status,200);
      const raw=readFileSync(resolve(f.site,path.slice(1)));
      assert.deepEqual(Buffer.from(await r.arrayBuffer()),raw);
      assert.equal(r.headers.get("x-abf-dashboard-asset-sha256"),sha(raw));
      assert.match(r.headers.get("cache-control"),/no-store/);
      assert.match(r.headers.get("content-security-policy"),/connect-src 'self'/);
      assert.equal(r.headers.get("x-frame-options"),"DENY");
      assert.equal(r.headers.get("x-content-type-options"),"nosniff");
      assert.equal(r.headers.get("x-robots-tag"),"noindex, nofollow");
      const head=await get(path,{method:"HEAD"});assert.equal(head.status,200);assert.equal(await head.text(),"");
      assert.equal(head.headers.get("content-length"),String(raw.length));
    }
    assert.equal((await get("/admin/events/")).status,200);
    const redir=await get("/admin/events?v=2");assert.equal(redir.status,308);assert.equal(redir.headers.get("location"),"/admin/events/?v=2");
    for(const path of ["/","/admin","/admin/service","/admin/service/admin/beach-events","/admin/%73ervice/admin/beach-events","/admin/unknown","/v1/information-reports"])
      assert.equal((await get(path)).status,404,path);
    for(const method of ["POST","PUT","PATCH","DELETE","OPTIONS"]) assert.equal((await get("/admin/events/",{method})).status,405);
    for(const host of ["https://alabamabeachflag.com","https://www.alabamabeachflag.com","https://other.workers.dev","http://staging.alabamabeachflag.com"])
      assert.equal((await w.fetch(new Request(host+"/admin/events/"))).status,403);
  } finally {globalThis.fetch=saved;}
}));
const dep0="11111111-1111-4111-8111-111111111111", old="22222222-2222-4222-8222-222222222222", next="33333333-3333-4333-8333-333333333333", dep1="44444444-4444-4444-8444-444444444444";
const expectedBaseline=sha(dep0+"/"+old);
const bundle=Buffer.from("export default {fetch(){return new Response('fixture')}}");
const denied=async (url,opts)=>{assert.equal(opts.method,"GET");return new Response(null,{status:403});};
function simulated(options={}) {
  const calls=[], probes=[];let active=old, latest=old, deployment=dep0;
  const version=id=>({id,resources:{bindings:[],script:{etag:id===old?oldEtag:newEtag,handlers:["fetch"]},
    script_runtime:{compatibility_date:"2026-12-23",usage_model:"standard"}},annotations:{"workers/message":"ABF dashboard-only 42 "+sha(bundle),"workers/commit_sha":pins.site}});
  const call=async(method,path,body)=>{
    calls.push([method,path]);
    if(options.override){const value=options.override({method,path,body,active,latest,version});if(value!==undefined)return value;}
    if(method==="GET"){
      if(path==="/versions")return {items:[{id:latest}]};
      if(path==="/deployments")return {deployments:[{id:deployment,strategy:"percentage",versions:[{version_id:active,percentage:100}]}]};
      if(path==="/schedules")return {schedules:[]};
      if(path==="/subdomain")return {enabled:false,previews_enabled:false};
      if(path==="/versions/"+active||path==="/versions/"+next)return version(path.slice(10));
    }
    if(method==="POST"&&path==="/versions?bindings_inherit=strict"){
      assert.equal(active,old); assert.equal(latest,old);
      const metadata=JSON.parse(await body.get("metadata").text());
      assert.deepEqual(metadata.bindings,[]);assert.equal(metadata.main_module,"index.js");
      assert.deepEqual(metadata.compatibility_flags,[]);assert.deepEqual(Buffer.from(await body.get("index.js").arrayBuffer()),bundle);
      latest=next;return {id:next};
    }
    if(method==="POST"&&path==="/deployments"){
      assert.deepEqual(body.versions,[{version_id:next,percentage:100}]);
      assert.equal(body.strategy,"percentage"); assert.equal(active,old);assert.equal(latest,next);
      active=next;deployment=dep1;return {id:dep1};
    }
    assert.fail("unexpected call: "+method+" "+path);
  };
  const probe=async(host,path)=>{probes.push([host,path]); if(options.failAccess)throw Error("not protected")};
  return {calls,probes,params:{request:options.request??denied,probe,call,bundle,expectedBaseline,expectedEtag:oldEtag}};
}
test("credential scope checks both Pages and all four other ABF Workers, only GET; rejects readable or unavailable scope", async()=>{
  const seen=[];await verifyDenials("synthetic",async(url,opts)=>{seen.push(url);return denied(url,opts)});
  assert.equal(seen.length,6);
  for(const expected of ["alabamabeachflag-site","alabamabeachflag-site-staging","alabamabeachflag-api","alabamabeachflag-api-staging","alabamabeachflag-ipaws-production","alabamabeachflag-ipaws-staging"]) assert(seen.some(s=>s.endsWith("/"+expected)||s.endsWith("/"+expected+"/deployments")));
  for(const status of [200,404,429,500])await assert.rejects(verifyDenials("synthetic",async()=>new Response(null,{status})));
});
test("transport permits only fixed dashboard Worker GETs and version upload/activation, no alternate target, route, settings or deletion",async()=>{
  const urls=[];const call=transport("synthetic",async(url,opts)=>{urls.push([url,opts.method]);return Response.json({success:true,result:{}})});
  for(const p of ["/versions","/deployments","/schedules","/subdomain","/versions/"+old])await call("GET",p);
  await call("POST","/versions?bindings_inherit=strict",new FormData());
  await call("POST","/deployments",{strategy:"percentage",versions:[{version_id:next,percentage:100}]});
  for(const [method,path] of [["GET","/../alabamabeachflag-api/deployments"],["GET","/versions/../deployments"],["POST","/subdomain"],["POST","/schedules"],["DELETE","/deployments"],["PUT","/content"],["POST","/versions"],["POST","/deployments?force=true"],["POST","/routes"]])await assert.rejects(call(method,path));
  assert.equal(urls.length,7);assert(urls.every(([u])=>u.includes("/workers/scripts/"+worker+"/")));
});
test("scope reads exact bootstrap and Access only; no POST",async()=>{
  const sim=simulated();assert.equal(await execute(scope,sim.params),"scope");
  assert(sim.calls.every(([m])=>m==="GET"));assert.equal(sim.probes.length,4);
});
test("release uploads exactly one sealed version, then activates exactly that version and reads back",async()=>{
  const sim=simulated();assert.equal(await execute(e,sim.params),"release");
  assert.deepEqual(sim.calls.filter(([m])=>m==="POST"),[["POST","/versions?bindings_inherit=strict"],["POST","/deployments"]]);
  assert.equal(sim.probes.length,8);
});
test("before upload, rejects drift, extra binding, wrong runtime, schedules, previews, mixed deployment, Access failure and broad scope",async()=>{
  const scenarios=[
    {override:({path})=>path==="/subdomain"?{enabled:false,previews_enabled:true}:undefined},
    {override:({path})=>path==="/subdomain"?{enabled:true,previews_enabled:false}:undefined},
    {override:({path})=>path==="/schedules"?{schedules:[{}]}:undefined},
    {override:({path})=>path==="/versions"?{items:[{id:next}]}:undefined},
    {override:({path})=>path==="/deployments"?{deployments:[{id:dep1,strategy:"percentage",versions:[{version_id:old,percentage:100}]}]}:undefined},
    {override:({path,version})=>{if(path!=="/versions/"+old)return;const v=version(old);v.resources.bindings=[{type:"kv_namespace"}];return v}},
    {override:({path,version})=>{if(path!=="/versions/"+old)return;const v=version(old);v.resources.script_runtime.compatibility_date="2020-01-01";return v}},
    {override:({path,version})=>{if(path!=="/versions/"+old)return;const v=version(old);v.resources.script.etag=newEtag;return v}},
    {failAccess:true},
    {request:async()=>new Response(null,{status:200})}
  ];
  for(const scenario of scenarios){const sim=simulated(scenario);await assert.rejects(execute(e,sim.params));assert.equal(sim.calls.filter(([m])=>m==="POST").length,0);}
});
test("after one upload, rejects binding/annotation/preview drift, missing result or unexpected activation; no repeat or activation",async()=>{
  for(const reason of ["binding","annotation","preview","bad-id","upload-active"]) {
    const sim=simulated({override:({path,method,latest,version})=>{
      if(reason==="bad-id"&&method==="POST"&&path.includes("bindings_inherit"))return {id:"bad"};
      if(reason==="binding"&&path==="/versions/"+next){const v=version(next);v.resources.bindings=[{type:"secret_text"}];return v;}
      if(reason==="annotation"&&path==="/versions/"+next){const v=version(next);v.annotations={};return v;}
      if(reason==="preview"&&latest===next&&path==="/subdomain")return {enabled:true,previews_enabled:true};
      if(reason==="upload-active"&&latest===next&&path==="/deployments")return {deployments:[{id:dep1,strategy:"percentage",versions:[{version_id:next,percentage:100}]}]};
    }});
    await assert.rejects(execute(e,sim.params));assert.deepEqual(sim.calls.filter(([m])=>m==="POST"),[["POST","/versions?bindings_inherit=strict"]]);
  }
});
test("if activation response or readback fails, stops without retry or rollback",async()=>{
  for(const failure of ["reply","readback"]){
    const sim=simulated({override:({method,path,active})=>{
      if(failure==="reply"&&method==="POST"&&path==="/deployments")throw Error("lost response");
      if(failure==="readback"&&active===next&&path==="/schedules")return {schedules:[{}]};
    }});
    await assert.rejects(execute(e,sim.params));
    assert.deepEqual(sim.calls.filter(([m])=>m==="POST"),[["POST","/versions?bindings_inherit=strict"],["POST","/deployments"]]);
  }
});
