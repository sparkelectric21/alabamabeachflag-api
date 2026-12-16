// Only promote an already uploaded, independently approved general-Worker version.
// No upload, trigger, route, secret, binding or application-policy mutations.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

export const ACCOUNT = "f4e7da9b02077b67a28c51909f7e742d";
export const WORKER = "alabamabeachflag-api";
export const SCRIPT_TAG = "e0ae6b2550c448cabbbcc3f3c38d2fc1";
export const BUILD_COMMAND = "npx wrangler versions upload --config wrangler.jsonc";
const REPO = "sparkelectric21/alabamabeachflag-api";
const ROOT = resolve(import.meta.dirname, "..");
const API_ROOT = "https://api.cloudflare.com/client/v4";
const WORKER_PATH = "/accounts/" + ACCOUNT + "/workers/scripts/" + WORKER;
const CONFIG = "wrangler.jsonc";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{40}$/;
const HASH = /^[a-f0-9]{64}$/;
const SECRET_NAMES = ["REFRESH_SECRET", "WEATHERKIT_KEY_ID", "WEATHERKIT_PRIVATE_KEY", "WEATHERKIT_SERVICE_ID", "WEATHERKIT_TEAM_ID"];
const BLOCKED_BINDINGS = [
  "ACCESS_PRODUCTION_ROUTINE_EVENT_AUD", "ACCESS_PRODUCTION_ROUTINE_EVENT_SERVICE_TOKENS",
  "ACCESS_ROUTINE_EVENT_SERVICE_TOKENS", "ABF_PRODUCTION_ROUTINE_EVENT_READ_ENABLED",
  "ABF_PRODUCTION_ROUTINE_EVENT_WRITE_ENABLED", "APP_ENVIRONMENT"
];

function assert(ok, reason) { if (!ok) throw new Error(reason); }
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
function equal(a, b) { return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b)); }
const sorted = items => [...items].sort();

export function parseJsonc(source) {
  let out = "", string = false, escaped = false, line = false, block = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i], n = source[i + 1];
    if (line) { if (c === "\n") { line = false; out += c; } continue; }
    if (block) { if (c === "*" && n === "/") { block = false; i++; } continue; }
    if (string) { out += c; if (escaped) escaped = false; else if (c === "\\") escaped = true; else if (c === '"') string = false; continue; }
    if (c === '"') { string = true; out += c; }
    else if (c === "/" && n === "/") { line = true; i++; }
    else if (c === "/" && n === "*") { block = true; i++; }
    else out += c;
  }
  assert(!string && !block, "invalid_config");
  return JSON.parse(out);
}

export function validateApproval(e) {
  assert(e.GITHUB_EVENT_NAME === "workflow_dispatch" && e.GITHUB_REF === "refs/heads/main" && e.GITHUB_REPOSITORY === REPO, "manual_main_only");
  assert(e.RELEASE_ENABLED === "approved-disabled-baseline" && e.CONFIRMATION === "PROMOTE_ABF_DISABLED_BASELINE", "release_gate_closed");
  assert(SHA.test(e.APPROVED_COMMIT ?? "") && SHA.test(e.APPROVED_PREVIOUS_COMMIT ?? "") && e.GITHUB_SHA === e.APPROVED_COMMIT, "invalid_commit_approval");
  assert(HASH.test(e.APPROVED_CONFIG_SHA256 ?? "") && /^[A-Za-z0-9][A-Za-z0-9._:/-]{2,127}$/.test(e.APPROVAL_REFERENCE ?? ""), "invalid_change_approval");
  for (const name of ["APPROVED_VERSION", "APPROVED_PREVIOUS_VERSION", "APPROVED_PREVIOUS_DEPLOYMENT"])
    assert(UUID.test(e[name] ?? ""), "invalid_version_approval");
  assert(e.APPROVED_VERSION !== e.APPROVED_PREVIOUS_VERSION && e.APPROVED_COMMIT !== e.APPROVED_PREVIOUS_COMMIT, "not_a_new_release");
}

export function validateConfig(config) {
  assert(config.name === WORKER && config.main === "src/index.ts" && !config.env, "wrong_worker_configuration");
  assert(config.vars?.VERIFICATION_ALERT_ENVIRONMENT === "production" && config.vars?.HISTORICAL_DATA_ENVIRONMENT === "production" && config.vars?.ALLOW_LEGACY_REFRESH_SECRET === "false", "wrong_environment");
  assert(BLOCKED_BINDINGS.every(k => !(k in config.vars)), "routine_access_must_be_absent");
  assert(equal(config.kv_namespaces, [{ binding: "BEACH_DATA", id: "ca98e7fd98f74c04bee0d8a2b0449d38" }]), "wrong_production_kv");
  assert(config.d1_databases?.length === 1 && config.d1_databases[0].binding === "HISTORICAL_DATA" && config.d1_databases[0].database_id === "2367de8c-b0d9-47f0-b419-d1c15b701ad8", "wrong_production_d1");
  assert(equal(config.durable_objects?.bindings, [{name:"REFRESH_COORDINATOR",class_name:"RefreshCoordinator"},{name:"VERIFICATION_COORDINATOR",class_name:"VerificationCoordinator"}]), "wrong_coordinators");
}

function bindings(version) {
  const arr = version.resources?.bindings;
  assert(Array.isArray(arr) && arr.every(b => typeof b.name === "string" && typeof b.type === "string") && new Set(arr.map(b => b.name)).size === arr.length, "invalid_version_bindings");
  // Secret contents are not returned by this API. Never accept or log a secret value.
  assert(arr.filter(b => b.type === "secret_text").every(b => Object.keys(b).every(k => ["name","type"].includes(k))), "unexpected_secret_metadata");
  return Object.fromEntries(arr.map(b => [b.name,b]));
}

export function validateVersion(version, targetId, config) {
  validateConfig(config);
  assert(version.id === targetId && version.metadata?.has_preview === false, "version_identity_or_preview_mismatch");
  const bs = bindings(version), expected = [...Object.keys(config.vars), ...SECRET_NAMES, "AI","BEACH_DATA","HISTORICAL_DATA","REFRESH_COORDINATOR","VERIFICATION_COORDINATOR","VERIFICATION_ALERT_EMAIL"];
  assert(equal(sorted(Object.keys(bs)), sorted(expected)), "unexpected_production_binding");
  assert(BLOCKED_BINDINGS.every(k => !(k in bs)), "routine_access_must_be_absent");
  for (const [name,v] of Object.entries(config.vars)) assert(bs[name]?.type === "plain_text" && bs[name]?.text === v, "production_variable_mismatch");
  for (const name of SECRET_NAMES) assert(bs[name]?.type === "secret_text", "production_secret_binding_mismatch");
  assert(bs.BEACH_DATA?.type === "kv_namespace" && bs.BEACH_DATA?.namespace_id === config.kv_namespaces[0].id, "production_kv_mismatch");
  assert(bs.HISTORICAL_DATA?.type === "d1" && bs.HISTORICAL_DATA?.database_id === config.d1_databases[0].database_id, "production_d1_mismatch");
  assert(bs.AI?.type === "ai" && bs.VERIFICATION_ALERT_EMAIL?.type === "send_email" && bs.VERIFICATION_ALERT_EMAIL?.destination_address === config.send_email?.[0]?.destination_address && equal(bs.VERIFICATION_ALERT_EMAIL?.allowed_sender_addresses, config.send_email?.[0]?.allowed_sender_addresses), "production_service_binding_mismatch");
  for (const b of config.durable_objects.bindings)
    assert(bs[b.name]?.type === "durable_object_namespace" && bs[b.name]?.class_name === b.class_name && typeof bs[b.name]?.namespace_id === "string", "production_coordinator_mismatch");
  const runtime = version.resources?.script_runtime;
  assert(runtime?.migration_tag === config.migrations.at(-1)?.tag && runtime?.compatibility_date === config.compatibility_date && equal(sorted(runtime?.compatibility_flags ?? []), sorted(config.compatibility_flags)), "production_runtime_mismatch");
  const script = version.resources?.script;
  assert(equal(sorted(script?.handlers ?? []),["fetch","scheduled"]) && equal(sorted((script?.named_handlers ?? []).map(h => h.name)),["RefreshCoordinator","VerificationCoordinator"]), "production_handler_mismatch");
}

export function validatePair(previous, candidate, config, approval) {
  validateVersion(previous, approval.APPROVED_PREVIOUS_VERSION, config);
  validateVersion(candidate, approval.APPROVED_VERSION, config);
  assert(equal(bindings(previous), bindings(candidate)), "binding_drift");
  assert(equal(previous.resources.script_runtime,candidate.resources.script_runtime), "runtime_drift");
  assert(equal(previous.resources.script.named_handlers,candidate.resources.script.named_handlers), "handler_drift");
  assert(candidate.resources.script.etag && previous.resources.script.etag && candidate.resources.script.etag !== previous.resources.script.etag, "code_digest_not_distinct");
}

function validateTrigger(t) {
  assert(t?.external_script_id === SCRIPT_TAG && equal(t.branch_includes,["main"]) && equal(t.branch_excludes,[]) && t.deploy_command === BUILD_COMMAND && t.root_directory === "/", "build_trigger_not_upload_only");
  const repo = t.repo_connection;
  assert(repo?.provider_account_name === "sparkelectric21" && repo.repo_name === WORKER && repo.provider_type === "github", "wrong_build_repository");
}
export function validateBuilds(result, triggers, e) {
  assert(Array.isArray(triggers) && triggers.length === 1, "unexpected_build_trigger");
  validateTrigger(triggers[0]);
  for (const [id, commit, isCandidate] of [[e.APPROVED_PREVIOUS_VERSION, e.APPROVED_PREVIOUS_COMMIT,false],[e.APPROVED_VERSION,e.APPROVED_COMMIT,true]]) {
    const b = result?.builds?.[id], m = b?.build_trigger_metadata;
    assert(b?.status === "stopped" && b.build_outcome === "success" && m?.commit_hash === commit && m.branch === "main", "unverified_version_build");
    assert(m.provider_account_name === "sparkelectric21" && m.repo_name === WORKER && m.provider_type === "github" && m.root_directory === "/" && m.build_command === "", "wrong_build_provenance");
    if (isCandidate) {
      assert(m.deploy_command === BUILD_COMMAND, "candidate_not_upload_only");
      validateTrigger(b.trigger);
    }
  }
}

export function validateDeployment(current, id, version) {
  assert(current?.id === id && current.versions?.length === 1 && current.versions[0].version_id === version && current.versions[0].percentage === 100, "active_deployment_changed");
}
export function validateCron(schedules, config) {
  assert(Array.isArray(schedules?.schedules) && equal(sorted(schedules.schedules.map(s => s.cron)), sorted(config.triggers.crons)), "production_cron_mismatch");
}

function git(args) {
  const env = {...process.env};
  delete env.ABF_PRODUCTION_DEPLOY_TOKEN;
  delete env.ABF_PRODUCTION_BUILD_READ_TOKEN;
  return execFileSync("git",args,{cwd:ROOT,encoding:"utf8",stdio:["ignore","pipe","pipe"],env,timeout:30000}).trim();
}
function verifyTree(e) {
  assert(git(["rev-parse","HEAD"]) === e.APPROVED_COMMIT, "wrong_checkout");
  assert(git(["ls-remote","https://github.com/"+REPO+".git","refs/heads/main"]).split(/\s+/)[0] === e.APPROVED_COMMIT, "main_moved");
  assert(!git(["status","--porcelain"]), "dirty_reviewed_tree");
  const source = readFileSync(resolve(ROOT,CONFIG),"utf8");
  assert(createHash("sha256").update(source).digest("hex") === e.APPROVED_CONFIG_SHA256, "configuration_digest_mismatch");
  return parseJsonc(source);
}
// Emit only allowlisted operation names, status numbers and numeric error codes.
// Never log a credential, request URL, response message/body, or transport exception.
function apiOperation(path, method) {
  if (path === WORKER_PATH+"/deployments") return method==="POST"?"create_deployment":"list_deployments";
  if (path.startsWith(WORKER_PATH+"/versions/") && UUID.test(path.slice((WORKER_PATH+"/versions/").length))) return "get_version";
  if (path === WORKER_PATH+"/schedules") return "get_schedules";
  if (path === WORKER_PATH+"/subdomain") return "get_subdomain";
  const base="/accounts/"+ACCOUNT+"/builds";
  if (path.startsWith(base+"/builds?version_ids=")) return "build_version_provenance";
  if (path===base+"/workers/"+SCRIPT_TAG+"/triggers") return "list_build_triggers";
  return "unknown";
}
function failApi(operation, reason, status, payload) {
  const codes=Array.isArray(payload?.errors)?payload.errors.map(x=>x?.code).filter(x=>Number.isSafeInteger(x)&&x>=0&&x<=99999999).slice(0,5):[];
  const safeStatus=Number.isInteger(status)&&status>=100&&status<=599?String(status):"unavailable";
  console.error("Cloudflare API request failed: operation="+operation+" reason="+reason+" http_status="+safeStatus+(codes.length?" error_codes="+codes.join(","):""));
  throw new Error("cloudflare_api_failed");
}
export async function api(path, token, body) {
  const method=body===undefined?"GET":"POST", operation=apiOperation(path,method);
  let r;
  try {
    r=await fetch(API_ROOT+path,{
      method,
      headers:{Authorization:"Bearer "+token,...(body===undefined?{}:{"Content-Type":"application/json"})},
      body:body===undefined?undefined:JSON.stringify(body),redirect:"error",signal:AbortSignal.timeout(30000)
    });
  } catch { failApi(operation,"transport",undefined); }
  let payload;
  try { payload=await r.json(); }
  catch { failApi(operation,r.ok?"invalid_json":"http_error",r.status); }
  if (!r.ok) failApi(operation,"http_error",r.status,payload);
  if (payload?.success!==true) failApi(operation,"api_error",r.status,payload);
  return payload.result;
}
async function smoke() {
  const base = "https://www.alabamabeachflag.com";
  for (const path of ["/admin/service/admin/beach-events","/admin/service/operations/admin/beach-events"]) {
    const r=await fetch(base+path,{redirect:"manual",signal:AbortSignal.timeout(15000)});
    assert([301,302,303,307,308,401,403].includes(r.status),"anonymous_admin_access_not_denied");
  }
  const r=await fetch("https://alabamabeachflag-api.sparkelectricalservicesllc.workers.dev/v1/beach-conditions",{redirect:"error",signal:AbortSignal.timeout(15000)});
  assert(r.ok && r.headers.get("content-type")?.includes("application/json"),"public_conditions_endpoint_failed");
  assert(typeof await r.json()==="object","public_conditions_response_invalid");
}

async function main(e) {
  validateApproval(e);
  const config=verifyTree(e);
  validateConfig(config);
  const deployToken=e.ABF_PRODUCTION_DEPLOY_TOKEN, buildToken=e.ABF_PRODUCTION_BUILD_READ_TOKEN;
  assert(typeof deployToken==="string" && deployToken.length>=20 && typeof buildToken==="string" && buildToken.length>=20 && deployToken!==buildToken,"missing_separate_release_credentials");
  const get = p => api(WORKER_PATH+p,deployToken);
  const buildBase="/accounts/"+ACCOUNT+"/builds";
  const getActive=async()=> (await get("/deployments")).deployments?.[0];
  const getVersion=id=>get("/versions/"+id);
  validateDeployment(await getActive(),e.APPROVED_PREVIOUS_DEPLOYMENT,e.APPROVED_PREVIOUS_VERSION);
  const [previous,candidate,schedules,subdomain,builds,triggers]=await Promise.all([
    getVersion(e.APPROVED_PREVIOUS_VERSION),getVersion(e.APPROVED_VERSION),get("/schedules"),get("/subdomain"),
    api(buildBase+"/builds?version_ids="+e.APPROVED_PREVIOUS_VERSION+","+e.APPROVED_VERSION,buildToken),
    api(buildBase+"/workers/"+SCRIPT_TAG+"/triggers",buildToken)
  ]);
  validatePair(previous,candidate,config,e);
  validateBuilds(builds,Array.isArray(triggers)?triggers:triggers?.triggers,e);
  validateCron(schedules,config);
  assert(subdomain?.enabled===config.workers_dev,"workers_dev_mismatch");
  await smoke();
  console.log("Preflight passed. Approved previous version (rollback): "+e.APPROVED_PREVIOUS_VERSION);
  console.log("Approved candidate: "+e.APPROVED_VERSION+" | approval: "+e.APPROVAL_REFERENCE);
  // Reconfirm the immutable checkout and live deployment immediately before the sole POST.
  verifyTree(e);
  validateDeployment(await getActive(),e.APPROVED_PREVIOUS_DEPLOYMENT,e.APPROVED_PREVIOUS_VERSION);
  let activated;
  try {
    activated=await api(WORKER_PATH+"/deployments",deployToken,{
      strategy:"percentage",versions:[{version_id:e.APPROVED_VERSION,percentage:100}],
      annotations:{"workers/message":"ABF disabled routine operations "+e.APPROVED_COMMIT+" "+e.APPROVAL_REFERENCE}
    });
    assert(UUID.test(activated?.id??""),"unknown_deployment_response");
    validateDeployment(await getActive(),activated.id,e.APPROVED_VERSION);
    validatePair(previous,await getVersion(e.APPROVED_VERSION),config,e);
    validateCron(await get("/schedules"),config);
    assert(equal(await get("/subdomain"),subdomain),"subdomain_drift");
    await smoke();
  } catch {
    // Never retry or roll back blindly; a timeout can follow a successful POST.
    console.error("Promotion or readback uncertain. Inspect active deployment before any recovery. Prior approved rollback version: "+e.APPROVED_PREVIOUS_VERSION);
    try { const d=await getActive(); console.error("Observed version: "+(UUID.test(d?.versions?.[0]?.version_id??"")?d.versions[0].version_id:"unknown")); } catch { console.error("Active version could not be read."); }
    throw new Error("promotion_or_readback_failed");
  }
  console.log("Exact version active at 100%; unchanged binding/runtime/cron and access-denial smoke checks passed. Both routine service gates absent. Confirm human-admin access and monitor public API before further rollout.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.env).catch(error=>{console.error("ABF release blocked or unverified: "+(/^[a-z_]+$/.test(error?.message??"")?error.message:"release_failed"));process.exitCode=1;});
}
