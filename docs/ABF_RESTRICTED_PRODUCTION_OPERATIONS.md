# Restricted production routine-event operations proposal

Status: **draft, disabled by default, not for deployment until separately approved.** No production or staging settings, secrets, policies, scheduled jobs, workflows, or deployment configuration are changed by this PR.

## Connection and access boundaries

- Use a new Cloudflare Access service-only application scoped to `www.alabamabeachflag.com/admin/service/operations/admin/*`. The existing Worker route already covers this path. Never change the existing human admin application's policy or audience; do not reuse the staging service identity or any full-admin token.
- The backend requires the dedicated production audience, a validated Access JWT with an empty subject and exact registered service client ID, an explicitly production-labeled runtime, and the canonical HTTPS origin and dedicated URL prefix. A valid token for the existing admin audience cannot assume this role. The dedicated route denies regular admins as a separate defense.
- Future approved configuration: `APP_ENVIRONMENT=production`, `ACCESS_PRODUCTION_ROUTINE_EVENT_AUD`, `ACCESS_PRODUCTION_ROUTINE_EVENT_SERVICE_TOKENS`. Store credentials in a separate protected GitHub environment in the private operations repository; no secret values belong in a source file, issue, PR, or chat. These values are absent in this PR.
- `ABF_PRODUCTION_ROUTINE_EVENT_READ_ENABLED=true` enables only allowed GET requests. `ABF_PRODUCTION_ROUTINE_EVENT_WRITE_ENABLED=true` additionally permits single imported-event PATCH requests. Both default to off and require separately approved configuration. No wildcard production permission, no Cloudflare deployment credential in operations repo.

## Mutation safeguards

Only informational imported events with no access, parking or traffic impact may be corrected, approved, published or disregarded. Source evidence and exact revision are mandatory. Approval and publication are separate; uncertain location, stale event, duplicate, unconfirmed source, or changed revision blocks publishing. Production also requires provider mode enabled, clear legal status, official or authorized provider authority, and global/domain/provider operational controls enabled. Never alter flags, weather, rip currents, alerts, water quality, tides, access conditions, rules, notifications, providers, or operational controls. No direct storage writes by the operator, deletion, event creation, or source link overrides.

Review notes and source evidence persist in event history, with production actor identity separated from staging. Existing admin behavior and staging role remain. Re-read and verify each action. KV read/put revision checks are not atomic transaction locks; serialize operations, never retry a mutation blindly after a timeout, compare revisions and reread status and audit. Escalate uncertainty or concurrent changes. Official source URL plus a note is evidence, not automated proof; independently verify the event on an authoritative source.

## Required release sequence

1. Review draft and complete repo checks. Verify independent scheduled staging read-only run. Staging live disregard plus audit succeeded; positive correction, approval and publication were tested with disposable in-memory records, not production.
2. Separately approve production code deployment through existing protected governance. Ship with both gates disabled, obtain rollback version, confirm ordinary human admin and public/safety endpoints are unaffected.
3. Separately authorize provisioning the new narrow Access service identity/application and secure environment secrets. Validate exact path, audience, TTL, existing human admin protection and rejected general admin paths. Do not attach to existing human policy. Confirm no production writes and no data access beyond scope.
4. Separately enable read gate and confirm read-only unattended workflow. Read and sanitize inventory, compare operational reports, test denied writes and forbidden endpoints. No production event mutation.
5. Separately enable write gate and execute a single preverified routine action, with audit/record readback and unrelated records unchanged. Never publish a synthetic event in production. If source is uncertain, do not act.
6. Only after success and explicit approval, update scheduled task to use the production path. Stop on systemic failures and report meaningful exceptions. Revoke dedicated token, disable both gates and remove the dedicated policy/application if rollback needed. Existing human admin and staging policy remain untouched.

No release workflow modifications, credential provisioning, or actual deployment are authorized by this draft. Follow existing production release governance.