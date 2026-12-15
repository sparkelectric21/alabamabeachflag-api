# ABF AI Operations: staging-only pilot

Status: proposed, disabled by default. No production deployment or credential changes are part of this branch.

## Scope

The separate `ACCESS_ROUTINE_EVENT_SERVICE_TOKENS` allowlist uses an independently verified Cloudflare Access JWT common_name. The token must never be added to the full-administrator allowlist. It cannot operate outside the isolated staging environment or staging website origin. A token listed in both allowlists is restricted, not elevated.

Allowed GET requests: event list and history, provider health, verification, historical summary and environment diagnostics. Allowed write: revision-checked PATCH of a single imported informational event using the normal audit/snapshot workflow. No permanent deletion, create, rules, provider configuration, notification settings, announcements, safety data, refreshes, operational controls, or production. No direct database writes.

PATCH accepts status (approved, published, disregarded), title, summary, fullDescription, verificationSource and verificationNote. The source must be a stored official source link over HTTPS; note records date/location verification and decision reasoning. This is audit evidence, not proof of a live source fetch: the operator must independently verify official source data. Event time, location, impact, source links, rules and other high-impact fields are excluded from the pilot. Publication requires a separate approval of the same source revision; no publication with ambiguous exact-beach evidence, duplicate/source-change flags or expired end time. Disregard is limited to unpublished review records.

## Remaining steps (do not enable until reviewed)

1. Run repo typecheck and full test suite; check generated Worker types if staging vars are regenerated. The staging role remains unconfigured; the existing Wrangler configuration is unchanged. Add the staging-only variable and regenerate types as part of the reviewed deployment.
2. Provision an expiring dedicated Access Service Token, with Service Auth policy scoped only to staging admin API, then store its secret in a secure connection's credential store, never in source, chat, or logs. Add its client ID to the *restricted* staging variable only. Validate the separate staging audience, test unauthorized token and paths, and revoke as rollback.
3. Test with synthetic records in staging, including valid approval then publication, stale If-Match failure, ambiguous source rejection, blocked production, DELETE, notification and safety endpoints, and audit evidence. Staging must not fetch providers, send email, or publish production.
4. Establish a supported unattended connection for the scheduled ChatGPT task (a scoped app/connector if available). Cloudflare account-management tooling alone is not a client for custom API URLs. Verify a scheduled run actually authenticates without browser login before enabling autonomous mutations. No credential is provisioned by this PR.
5. Review production changes separately: production remains explicitly blocked by this pilot. Do not merge/deploy production as a shortcut.

Rollback: remove the service-auth policy and revoke the dedicated token; disable the restricted staging variable. Leave the existing administrator and verification policies intact.
