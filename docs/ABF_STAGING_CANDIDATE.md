# Isolated staging candidate review

This manual workflow is a proposal for [API #24](https://github.com/sparkelectric21/alabamabeachflag-api/pull/24) and [dashboard #6](https://github.com/sparkelectric21/alabamabeachflag-site/pull/6). Opening a draft or approving a code review does not authorize a release. Never use the older identity pilot for these bundles.

| Candidate | Immutable git commit |
| --- | --- |
| API | e22bdb61fae04656ebfcdfbc8100b174bc8d9409 |
| Site | be2504133d2c80ba3fa04d2e44d889700daf0e3f |

## Before merge

- Review the new workflow and both helper scripts together with their exact SHA-256 pins in the governance validator. Recalculate digests independently. Never accept a moving ref, different tree, unexpected target, migration, or new trigger. Leave the production and pilot pins in place.
- Run `node scripts/validate-production-release-governance.mjs` and `node --test scripts/staging-candidate.test.mjs scripts/abf-production-release.test.mjs` at the API repository root. Run the release governance Vitest suite. Review the complete candidate checks separately.
- Confirm what a merge to main would trigger on GitHub and Cloudflare. Merging the controls requires explicit approval and does not require merging either application candidate.

## Verification only

After the manual workflow exists on the default branch, select **verify**, supply both exact commits and enter VERIFY_STAGING. Only the build job should run. It checks independent source trees, runs tests using native SQLite, creates an offline staging bundle and seals the Worker, source map and 50 static assets with SHA-256. The site inventory also has a separate pin over the sorted paths and Git blob IDs. Public workflow logs and artifacts must contain no private data. The artifact expires in three days.

The manifest records the control revision, sources, config, checks, file digests and hashed rollback references. A fresh release run builds its own artifact. Never promote a different run's artifact. Independently review that run's exact manifest and contents.

## Required external checks before release

1. Obtain explicit approval for a staging deployment. Recheck the staging Worker and Pages history. Retain both immutable rollback targets and versions in the private release record. The Worker baseline digest covers the active deployment ID, a slash and the exact 100% version ID. The Pages digest covers its canonical deployment ID. Hash UTF-8 without a newline.
2. Verify live route ownership, Access policies on the staging hostname, API, project alias and wildcard immutable aliases, staging-only storage and compatible schema. Verify an authenticated restricted event read returns 200 and privileged operations are denied. Anonymous controls alone cannot prove restricted access. No change to service identities, Access, routes, provider settings or schedules belongs in this release.
3. Verify protected GitHub environments **abf-api-staging-release** and **abf-site-staging-release**. Restrict both to main, require trusted reviewers, prevent bypass and separate review from the requester wherever supported. Never rely on auto-created environments. Do not dispatch release mode until protections and permission scope have been verified independently.
4. Only environment-scoped secrets named ABF_STAGING_API_RELEASE_TOKEN and ABF_STAGING_SITE_RELEASE_TOKEN respectively are eligible. Never reuse production or personal credentials. Verify the first can read the required staging Worker state and upload and activate versions only for that staging Worker. Verify the second can perform direct upload to the isolated staging Pages project. Account-wide privileges can reach other projects. If effective isolation cannot be established, hold deployment and escalate. Never place credentials or private IDs in inputs, artifacts, issues or logs.

## Two protected decisions

Select **release** with the same source pins and RELEASE_STAGING_ONLY only after authorization. No reruns. A protected environment reviewer must independently confirm the run, exact manifest, baseline and requested scope before granting each decision. The environment variable ABF_STAGING_REVIEW must equal the stage name, run ID and manifest SHA-256 separated by slashes, with no whitespace. The workflow never writes settings. Keep these values out of repository-wide variables. If a runner cannot see the reviewed value, stop.

| Stage | Review value format | Required evidence |
| --- | --- | --- |
| Worker | api/RUN_ID/MANIFEST_SHA256 | Confirm version and site rollback targets, disabled side effects, restricted reads and unchanged staging-only bindings |
| Dashboard | site/RUN_ID/MANIFEST_SHA256 | Confirm Worker readback, restricted smoke tests with the prior site, no live provider or email effects and protected custom and preview hosts |

The Worker job uses strict binding inheritance from the verified latest active version, checks the new version before switching traffic and verifies 100% activation. It makes no migration, route, schedule or secret updates. The site job is separate. Pages calls the canonical deployment of any project its production environment. Here that means only the isolated alabamabeachflag-site-staging project. Its main branch is a direct upload label, with no Git integration. Public site and IPAWS targets are excluded.

After API activation, pause before the site job. Repeat the restricted read and privilege-denial checks. After the site job, verify the correct immutable deployment and Access on every alias. Confirm the staging banner, same-origin API, no-store headers and absence of production network traffic. With offline fixtures test stale or missing counts, an empty calendar, rejected events, incident matching, historical failure stages, conflicting locations, keyboard access and read-only filtering. Do not enable live fixture mode. Record the digests, decision, reviewer, timestamps, readbacks and rollback references privately. No incident is resolved by a successful deployment alone.

## Stop and recover

On an unexpected result, withhold further approval. An uploaded inactive version, an accepted request without readback and a failed post-deployment check all require inspection. Never blindly rerun or activate another version. Record current state, compare deployment history to the saved rollback targets and resolve uncertainty first. With explicit rollback authority restore the previous staging Pages bundle if changed, then the previous Worker version if changed. Verify routing, bindings, disabled side effects and access again. Never roll back data or change safeguards to force success. Production needs separate review and authorization.
