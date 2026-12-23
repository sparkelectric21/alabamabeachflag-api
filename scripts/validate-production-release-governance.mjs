import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const workflowDirectory = resolve(root, process.argv.find((value) => value.startsWith("--workflow-dir="))?.slice(15) ?? ".github/workflows");
const packagePath = resolve(root, process.argv.find((value) => value.startsWith("--package="))?.slice(10) ?? "package.json");
const releaseName = "ipaws-production-disabled-baseline.yml";
const stagingPilotName = "abf-api-staging-release.yml";
const abfPromotionName = "abf-production-disabled-baseline.yml";
const candidateName = "abf-staging-candidate.yml";
const scopeCheckName = "abf-staging-credential-check.yml";
const apiOnlyName = "abf-staging-api-only.yml";
const siteOnlyName = "abf-staging-site-only.yml";
const allowedWorkflowNames = new Set([releaseName, "ipaws-staging.yml", stagingPilotName, abfPromotionName, candidateName, scopeCheckName, apiOnlyName, siteOnlyName]);
const failures = [];
const fail = (condition, message) => { if (condition) failures.push(message); };
const exactKeys = (value, keys, label) => fail(!value || typeof value !== "object" || Object.keys(value).sort().join(",") !== [...keys].sort().join(","), `${label} has unapproved properties`);
const files = readdirSync(workflowDirectory).filter((name) => /\.ya?ml$/i.test(name));

for (const name of files) fail(!allowedWorkflowNames.has(name), `unreviewed workflow file is forbidden: ${name}`);
// The new manual staging path is accepted only as this complete, reviewed set.
for (const [file, digest] of [
	[resolve(workflowDirectory, siteOnlyName), "31190bf9b6c418ad814a21c2b401c3dade58c5f16d1dc4377e3772e693fff507"],
	[resolve(root, "scripts/staging-site-only.mjs"), "5179afcb4788944ba9f5062af804ba703ef26e1c96d98a3ca0485d45b4ce78c6"],
	[resolve(root, "scripts/staging-site-only.test.mjs"), "b99043c19ba39248bcfe84c616b8af0a490a0c6b7d3b8f1c64884557b2350b15"],
	[resolve(workflowDirectory, apiOnlyName), "81abfda6e67885a5e2f13a39594ca886fb36ef9f97541c7402208b6d52b02cec"],
	[resolve(root, "scripts/staging-api-only.mjs"), "4202d85aaebbc30d64e40de380667a3e7a1999a13567ab6e005aba278d9ef2ce"],
	[resolve(workflowDirectory, scopeCheckName), "1f98f62f38c3f7dbe63b85239c91c9344d7cf42951717f140a497564b30f8736"],
	[resolve(workflowDirectory, candidateName), "fa88e7d360526b295f62315de56e0ab9aa1096851ab778b1748d71ef872b0754"],
	[resolve(root, "scripts/staging-candidate.mjs"), "17470d28998fcbda086faf7354084c4e8e73ba111351a4620ddde5699a4ba0f2"],
	[resolve(root, "scripts/release-staging-candidate.mjs"), "bd5562c10f71dd84dc49daa54ec17975a35e2fe4b4f4482c242d0d5132a327c7"],
]) {
	try {
		fail(createHash("sha256").update(readFileSync(file)).digest("hex") !== digest, "staging candidate control differs from review: " + file);
	} catch { failures.push("missing staging candidate control: " + file); }
}
// The isolated staging pilot is a one-shot reviewed workflow, not a general exception.
// Its immutable commit, configuration, environment, credential scope, and commands are pinned.
try {
	const stagingSource = readFileSync(resolve(workflowDirectory, stagingPilotName), "utf8");
	fail(createHash("sha256").update(stagingSource).digest("hex") !== "0788420ffedf659b4a351c2b0a63cb2830d05b5f4e5834cf6a07a4fff43347f3", "staging pilot workflow differs byte-for-byte from the reviewed definition");
} catch { failures.push("missing reviewed staging pilot workflow"); }
// Additive exception only: the manual general-Worker promotion must be pinned
// byte-for-byte, including the script that contains the sole live API request.
// Neither the IPAWS nor the staging workflow is relaxed or repurposed.
try {
	const abfSource = readFileSync(resolve(workflowDirectory, abfPromotionName), "utf8");
	fail(createHash("sha256").update(abfSource).digest("hex") !== "b4a9b74a75de4c92d906c29ee987ecd653072de1b79d9dd04a0f390d01d1cfe1", "ABF disabled-baseline promotion workflow differs from reviewed definition");
	const abfScript = readFileSync(resolve(root, "scripts/promote-abf-production-disabled.mjs"), "utf8");
	fail(createHash("sha256").update(abfScript).digest("hex") !== "2445788921e586d9aca3a1b048ed2d0eff64bd6e41abfe500cb4057bb009a42e", "ABF disabled-baseline promotion script differs from reviewed definition");
} catch { failures.push("missing reviewed ABF disabled-baseline promotion workflow or script"); }
let workflow;
try {
	const releaseSource = readFileSync(resolve(workflowDirectory, releaseName), "utf8");
	fail(createHash("sha256").update(releaseSource).digest("hex") !== "b1538d369c8636672b2d8982565b167de06ca7392d3ac123fa5a4fd221e24cf0", "manual release workflow differs byte-for-byte from the reviewed definition");
	workflow = JSON.parse(releaseSource);
} catch { failures.push(`missing or non-canonical manual release workflow: ${releaseName}`); }

if (workflow) {
	exactKeys(workflow, ["name", "on", "permissions", "concurrency", "jobs"], "release workflow");
	exactKeys(workflow.on, ["workflow_dispatch"], "release trigger");
	exactKeys(workflow.permissions, ["contents"], "release permissions");
	fail(workflow.permissions?.contents !== "read", "release workflow permissions must be contents: read");
	exactKeys(workflow.jobs, ["deploy-disabled-baseline"], "release jobs");
	const job = workflow.jobs?.["deploy-disabled-baseline"];
	exactKeys(job, ["if", "runs-on", "timeout-minutes", "environment", "env", "steps"], "release job");
	fail(job?.if !== "github.ref == 'refs/heads/main'", "release must run only from main");
	fail(job?.environment !== "ipaws-production-release", "release must use the protected ipaws-production-release environment");
	fail(job?.["runs-on"] !== "ubuntu-latest", "release runner is not reviewed");
	fail(job?.["timeout-minutes"] !== 20, "release timeout is not reviewed");
	fail(Object.values(job?.env ?? {}).some((value) => String(value).includes("secrets.")), "secrets must not be job-scoped");
	const names = [undefined, "Validate immutable approval inputs", undefined, undefined, "Verify repository and disabled deployment policy", "Build exact reviewed configuration without deploying", "Revalidate immutable reviewed tree", "Record disabled-baseline approval summary", "Deploy reviewed disabled baseline", "Verify deployed disabled baseline"];
	fail(!Array.isArray(job?.steps) || job.steps.length !== names.length, "release steps differ from the reviewed sequence");
	for (const [index, step] of (job?.steps ?? []).entries()) {
		fail(step["continue-on-error"] === true, "release gates must not continue after errors");
		fail(names[index] !== undefined && step.name !== names[index], `release step ${index + 1} is not the reviewed step`);
		const allowed = step.uses ? ["uses", "with"] : step.env ? ["name", "env", "run"] : step.shell ? ["name", "shell", "run"] : step.name ? ["name", "run"] : ["run"];
		exactKeys(step, allowed, `release step ${index + 1}`);
	}
	fail(job?.steps?.[0]?.uses !== "actions/checkout@11d5960a326750d5838078e36cf38b85af677262", "checkout action must remain digest-pinned");
	fail(job?.steps?.[2]?.uses !== "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020", "setup-node action must remain digest-pinned");
	fail(job?.steps?.[3]?.run !== "npm ci", "dependency install command is not reviewed");
	const allText = JSON.stringify(workflow);
	for (const required of ["IPAWS_PRODUCTION_RELEASE_ENABLED", "DEPLOY_DISABLED_IPAWS_BASELINE", "approved_config_sha256", "approved_evidence_sha256", "validate:ipaws-production-deploy", "validate:ipaws-production-evidence -- --require-complete", "wrangler deploy --dry-run", "git diff --exit-code", "git status --porcelain", "notificationsEnabled=false", "downstreamEffectsEnabled=false"])
		fail(!allText.includes(required), `release workflow is missing required gate: ${required}`);
	const deploy = job?.steps?.[8], verify = job?.steps?.[9];
	fail(deploy?.run !== "node scripts/deploy-ipaws-production-disabled-baseline.mjs", "live deployment command differs from the reviewed command");
	exactKeys(deploy?.env, ["CLOUDFLARE_API_TOKEN", "IPAWS_METRICS_READ_TOKEN"], "deployment step environment");
	fail(deploy?.env?.IPAWS_METRICS_READ_TOKEN !== "${{ secrets.IPAWS_METRICS_READ_TOKEN }}", "metrics secret must be scoped only to the deployment step");
	fail(verify?.run !== "node scripts/verify-ipaws-production-deployment.mjs --version-file=/tmp/ipaws-production-deployed-version --approved-commit=${APPROVED_COMMIT}", "post-deployment verification command differs from the reviewed command");
	exactKeys(verify?.env, ["CLOUDFLARE_API_TOKEN"], "verification step environment");
	for (const [index, step] of (job?.steps ?? []).entries()) {
		const token = step.env?.CLOUDFLARE_API_TOKEN;
		fail(index < 8 && token !== undefined, "deployment credential is exposed before deployment");
		fail(index >= 8 && token !== "${{ secrets.CLOUDFLARE_API_TOKEN }}", "deployment credential must be scoped to deploy and verification steps");
		fail(index !== 8 && step.env?.IPAWS_METRICS_READ_TOKEN !== undefined, "metrics secret must not be exposed outside deployment");
	}
}

for (const name of files) {
	const source = readFileSync(resolve(workflowDirectory, name), "utf8");
	if (name === releaseName || name === stagingPilotName || name === abfPromotionName || name === candidateName || name === scopeCheckName || name === apiOnlyName || name === siteOnlyName) continue;
	for (const pattern of [/\bwrangler\s+(?:deploy|versions\s+(?:deploy|upload)|rollback)\b(?![^\n]*--dry-run)/i, /\bnpm\s+run\s+deploy\b/i, /cloudflare\/wrangler-action|cloudflare\/pages-action|repository_dispatch|workflow_dispatch|workflow_call|pull_request_target|issue_comment|deployment_status/i, /api\.cloudflare\.com.*(?:workers|scripts|deployments|versions)/i])
		fail(pattern.test(source), `deployment-capable mechanism is forbidden outside ${releaseName}: ${name}`);
}

let packageJson;
try { packageJson = JSON.parse(readFileSync(packagePath, "utf8")); } catch { failures.push("package.json could not be parsed"); }
fail(packageJson?.scripts?.deploy !== "node scripts/refuse-direct-production-deploy.mjs", "npm deploy must fail closed and direct operators to the reviewed release workflow");

if (failures.length) { console.error(failures.map((failure) => `- ${failure}`).join("\n")); process.exit(1); }
console.log("Production release governance passed (strict manual IPAWS and ABF production, isolated staging pilot, and fail-closed direct deploy entry point).");
