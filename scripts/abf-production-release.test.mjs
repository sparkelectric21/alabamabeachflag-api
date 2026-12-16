import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  parseJsonc, validateApproval, validateConfig, validatePair, validateBuilds,
  validateDeployment, validateCron, SCRIPT_TAG, WORKER, BUILD_COMMAND, ACCOUNT, api
} from "./promote-abf-production-disabled.mjs";

const config = parseJsonc(readFileSync(resolve(import.meta.dirname,"../wrangler.jsonc"),"utf8"));
const id1="11111111-1111-4111-8111-111111111111", id2="22222222-2222-4222-8222-222222222222", dep="33333333-3333-4333-8333-333333333333";
const e={
  GITHUB_EVENT_NAME:"workflow_dispatch",GITHUB_REF:"refs/heads/main",GITHUB_REPOSITORY:"sparkelectric21/alabamabeachflag-api",
  RELEASE_ENABLED:"approved-disabled-baseline",CONFIRMATION:"PROMOTE_ABF_DISABLED_BASELINE",
  APPROVED_COMMIT:"b".repeat(40),GITHUB_SHA:"b".repeat(40),APPROVED_PREVIOUS_COMMIT:"a".repeat(40),
  APPROVED_CONFIG_SHA256:"c".repeat(64),APPROVAL_REFERENCE:"synthetic-test",
  APPROVED_VERSION:id2,APPROVED_PREVIOUS_VERSION:id1,APPROVED_PREVIOUS_DEPLOYMENT:dep
};
const copy=x=>structuredClone(x);
const version=(id,digest)=>({
  id,metadata:{has_preview:false},resources:{
    script_runtime:{migration_tag:config.migrations.at(-1).tag,compatibility_date:config.compatibility_date,compatibility_flags:config.compatibility_flags,usage_model:"standard"},
    script:{etag:digest,handlers:["fetch","scheduled"],named_handlers:[{name:"RefreshCoordinator",handlers:["class"]},{name:"VerificationCoordinator",handlers:["class"]}]},
    bindings:[
      ...Object.entries(config.vars).map(([name,text])=>({name,text,type:"plain_text"})),
      ...["REFRESH_SECRET","WEATHERKIT_KEY_ID","WEATHERKIT_PRIVATE_KEY","WEATHERKIT_SERVICE_ID","WEATHERKIT_TEAM_ID"].map(name=>({name,type:"secret_text"})),
      {name:"AI",type:"ai",project:"<catalog>"},{name:"BEACH_DATA",type:"kv_namespace",namespace_id:config.kv_namespaces[0].id},
      {name:"HISTORICAL_DATA",type:"d1",database_id:config.d1_databases[0].database_id},
      ...config.durable_objects.bindings.map((b,i)=>({name:b.name,class_name:b.class_name,type:"durable_object_namespace",namespace_id:String(i).repeat(32)})),
      {name:"VERIFICATION_ALERT_EMAIL",type:"send_email",destination_address:config.send_email[0].destination_address,allowed_sender_addresses:config.send_email[0].allowed_sender_addresses}
    ]
  }
});
const previous=version(id1,"a".repeat(64)),candidate=version(id2,"b".repeat(64));
const trigger={external_script_id:SCRIPT_TAG,branch_includes:["main"],branch_excludes:[],deploy_command:BUILD_COMMAND,root_directory:"/",repo_connection:{provider_account_name:"sparkelectric21",provider_type:"github",repo_name:WORKER}};
const build=(commit,deploy_command)=>({status:"stopped",build_outcome:"success",trigger:copy(trigger),build_trigger_metadata:{commit_hash:commit,branch:"main",provider_account_name:"sparkelectric21",provider_type:"github",repo_name:WORKER,root_directory:"/",build_command:"",deploy_command}});
const builds={builds:{[id1]:build(e.APPROVED_PREVIOUS_COMMIT,"npx wrangler deploy"),[id2]:build(e.APPROVED_COMMIT,BUILD_COMMAND)}};

test("validates exact reviewed main approval and rejects all absent or mismatched required gates",()=>{
  validateApproval(e);
  for (const [key,value] of Object.entries({
    RELEASE_ENABLED:"",CONFIRMATION:"yes",GITHUB_REF:"refs/heads/codex/test",GITHUB_EVENT_NAME:"push",GITHUB_REPOSITORY:"other/repo",
    APPROVED_COMMIT:"d".repeat(40),APPROVED_CONFIG_SHA256:"oops",APPROVED_VERSION:id1,APPROVED_PREVIOUS_DEPLOYMENT:"invalid",APPROVAL_REFERENCE:"\n"
  })) assert.throws(()=>validateApproval({...e,[key]:value}),undefined,key);
});
test("preserves disabled baseline and rejects service enablement and environment crossover",()=>{
  validateConfig(config);
  for (const name of ["ABF_PRODUCTION_ROUTINE_EVENT_READ_ENABLED","ABF_PRODUCTION_ROUTINE_EVENT_WRITE_ENABLED","ACCESS_PRODUCTION_ROUTINE_EVENT_AUD","ACCESS_ROUTINE_EVENT_SERVICE_TOKENS","APP_ENVIRONMENT"]) {
    const c=copy(config);c.vars[name]="true";assert.throws(()=>validateConfig(c));
  }
  const c=copy(config);c.kv_namespaces[0].id="staging";assert.throws(()=>validateConfig(c));
});
test("only promotes a different exact version with identical readback and no preview",()=>{
  validatePair(previous,candidate,config,e);
  for (const mutate of [
    c=>{c.metadata.has_preview=true;},
    c=>{c.id=id1;},
    c=>{c.resources.script.etag=previous.resources.script.etag;},
    c=>{c.resources.script_runtime.migration_tag="unexpected";},
    c=>{c.resources.script_runtime.usage_model="different";},
    c=>{c.resources.bindings.find(x=>x.name==="HISTORICAL_DATA").database_id="staging";},
    c=>{c.resources.bindings.find(x=>x.name==="REFRESH_COORDINATOR").namespace_id="unexpected";},
    c=>{c.resources.bindings.find(x=>x.name==="VERIFICATION_ALERTS_ENABLED").text="false";},
    c=>{c.resources.bindings.push({name:"ABF_PRODUCTION_ROUTINE_EVENT_WRITE_ENABLED",type:"plain_text",text:"true"});},
    c=>{c.resources.bindings=c.resources.bindings.filter(b=>b.name!=="WEATHERKIT_PRIVATE_KEY");},
    c=>{c.resources.bindings.find(b=>b.name==="WEATHERKIT_PRIVATE_KEY").text="untrusted";},
    c=>{c.resources.script.handlers=["fetch"];}
  ]) {const next=copy(candidate);mutate(next);assert.throws(()=>validatePair(previous,next,config,e));}
});
test("build mapping binds candidate to exact successful main upload and live upload-only trigger",()=>{
  validateBuilds(builds,[trigger],e);
  for(const mutate of [
    b=>{b.builds[id2].build_outcome="fail";},
    b=>{b.builds[id2].build_trigger_metadata.commit_hash="x".repeat(40);},
    b=>{b.builds[id2].build_trigger_metadata.branch="other";},
    b=>{b.builds[id2].build_trigger_metadata.deploy_command="npx wrangler deploy";},
    b=>{b.builds[id2].build_trigger_metadata.repo_name="other";},
    b=>{b.builds[id1].build_trigger_metadata.commit_hash=e.APPROVED_COMMIT;}
  ]){const next=copy(builds);mutate(next);assert.throws(()=>validateBuilds(next,[trigger],e));}
  assert.throws(()=>validateBuilds(builds,[{...trigger,deploy_command:"npx wrangler deploy"}],e));
  assert.throws(()=>validateBuilds(builds,[{...trigger,branch_includes:["*"]}],e));
  assert.throws(()=>validateBuilds(builds,[trigger,trigger],e));
});
test("active rollback and schedules must remain exact",()=>{
  validateDeployment({id:dep,versions:[{version_id:id1,percentage:100}]},dep,id1);
  assert.throws(()=>validateDeployment({id:dep,versions:[{version_id:id2,percentage:100}]},dep,id1));
  assert.throws(()=>validateDeployment({id:dep,versions:[{version_id:id1,percentage:99},{version_id:id2,percentage:1}]},dep,id1));
  validateCron({schedules:config.triggers.crons.map(cron=>({cron}))},config);
  assert.throws(()=>validateCron({schedules:[]},config));
});
test("Cloudflare failures log only allowlisted operation, status and numeric codes without credentials or raw body",async t=>{
  const token="fake-sensitive-test-credential", marker="sensitive-response-marker";
  const path="/accounts/"+ACCOUNT+"/workers/scripts/"+WORKER+"/deployments";
  const logs=[];
  t.mock.method(console,"error",(...args)=>logs.push(args.join(" ")));
  const fake=t.mock.method(globalThis,"fetch",async()=>new Response(JSON.stringify({success:false,errors:[{code:10000,message:marker},{code:marker,message:token}]}),{status:403}));
  await assert.rejects(api(path,token),/cloudflare_api_failed/);
  assert.match(logs[0],/operation=list_deployments reason=http_error http_status=403 error_codes=10000$/);
  fake.mock.mockImplementation(async()=>{throw new Error(token+" "+marker);});
  await assert.rejects(api(path,token),/cloudflare_api_failed/);
  assert.match(logs[1],/operation=list_deployments reason=transport http_status=unavailable$/);
  fake.mock.mockImplementation(async()=>new Response(JSON.stringify({success:false,errors:[{code:1234,message:marker}]}),{status:200}));
  await assert.rejects(api(path,token),/cloudflare_api_failed/);
  assert.match(logs[2],/operation=list_deployments reason=api_error http_status=200 error_codes=1234$/);
  fake.mock.mockImplementation(async()=>new Response(marker,{status:502}));
  await assert.rejects(api(path,token),/cloudflare_api_failed/);
  assert.match(logs[3],/operation=list_deployments reason=http_error http_status=502$/);
  assert.ok(logs.every(log=>!log.includes(token)&&!log.includes(marker)&&!log.includes(ACCOUNT)));
  assert.equal(fake.mock.callCount(),4);
  fake.mock.mockImplementation(async()=>new Response(JSON.stringify({success:true,result:{id:dep}}),{status:200}));
  assert.deepEqual(await api(path,token),{id:dep});
  assert.equal(logs.length,4);
});
test("CLI is inert without explicit approval; rejects before any git or Cloudflare request",()=>{
  const r=spawnSync(process.execPath,[resolve(import.meta.dirname,"promote-abf-production-disabled.mjs")],{env:{},encoding:"utf8",timeout:3000});
  assert.equal(r.status,1);
  assert.match(r.stderr,/manual_main_only/);
  assert.equal(r.stdout,"");
});
test("governance rejects any unreviewed change to the exact promotion workflow",()=>{
  const scratch=mkdtempSync(resolve(tmpdir(),"abf-governance-"));
  try {
    cpSync(resolve(import.meta.dirname,"../.github/workflows"),scratch,{recursive:true});
    const target=resolve(scratch,"abf-production-disabled-baseline.yml");
    const validator=resolve(import.meta.dirname,"validate-production-release-governance.mjs");
    const run=()=>spawnSync(process.execPath,[validator,"--workflow-dir="+scratch],{encoding:"utf8"});
    assert.equal(run().status,0);
    const original=readFileSync(target,"utf8");
    for(const alter of [
      w=>{w.on.push={};},
      w=>{w.jobs["promote-disabled-baseline"].environment="production";},
      w=>{w.jobs["promote-disabled-baseline"].steps.at(-1).run="npx wrangler deploy --config wrangler.jsonc";},
      w=>{w.jobs["promote-disabled-baseline"].steps[0].env={TOKEN:"${{ secrets.ABF_PRODUCTION_DEPLOY_TOKEN }}"};}
    ]) {
      const w=JSON.parse(original);alter(w);writeFileSync(target,JSON.stringify(w));
      const result=run();assert.equal(result.status,1);assert.match(result.stderr,/ABF disabled-baseline promotion workflow differs/);
    }
    rmSync(target);assert.match(run().stderr,/missing reviewed ABF disabled-baseline promotion workflow or script/);
  } finally {rmSync(scratch,{recursive:true,force:true});}
});
