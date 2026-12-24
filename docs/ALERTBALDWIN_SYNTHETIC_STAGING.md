# AlertBaldwin synthetic staging validation

This test-only harness exercises the candidate ingestion, authentication boundary,
replay reducer and regional comparison together. It does not connect to a Worker
route, Gmail, receiving-mail infrastructure, a live provider, KV, a database,
notifications, or any public report. The fixed fixture observations use fictional
2030 timestamps. The fixture verifier is NOT real DKIM/DMARC verification.

## Run locally or in test-only CI

From the API repository with its locked dependencies installed:

```sh
npm ci
npm test -- test/alert-baldwin-staging-fixture.spec.ts
npm run check
```

The test runner supplies in-memory staging labels and a synthetic fixture gate.
Do not change the checked-in environment configuration or toggle the deployed
staging fixture flag to run these tests. The harness rejects production,
ambiguous environments, disabled fixtures, and any live-provider or external
email flag not explicitly set to `false`. It does not accept externally supplied mail or city reports.

A successful output is explicitly wrapped as `synthetic-staging-only` with
`fixtureOnly: true`, `comparisonOnly: true` and
`automaticFailoverEnabled: false`. The nested comparison(s) are test values.
The envelope deliberately lacks the ordinary admin response's `alertBaldwin`
property. Never merge or unwrap a fixture into a deployed dashboard's data.
The site repository has corresponding local consumer contract tests; use the
exact API fixture output to exercise dashboard formatting offline.

## Approval boundary

Passing these tests establishes an offline integration, not a deployed staging
or production integration, real mail authentication, or municipal coverage.
Before any actual staging execution, separately review a restricted test-only
execution path with no production bindings, mail delivery, live providers or
public outputs, and obtain explicit deployment approval. Verify staging identity,
restricted access, isolation and read-only public behavior before and after any
approved staging deployment. Stop on uncertainty; rollback must restore the
previous staging version without touching production.

A live receiving path, real trusted verifier and recipient/routing configuration,
durable replay design, comparison-only delivery to an authorized private view,
and any potential fallback policy are future independent design and approval
gates. Neither matching city flag colors nor a regional alert establishes
tower-level coverage or the absence of purple advisories. Municipal evidence
remains authoritative; never publish automatically from this harness.

## Local Worker runtime execution boundary

The repository staging-isolation contract keeps `STAGING_SYNTHETIC_FIXTURES_ENABLED=false`
on deployed Workers. Preserve it. The dedicated test module
`test/fixtures/alert-baldwin-fixture-worker.ts` is not a deployed entrypoint,
not an admin route and not an Access policy. Do not add it to `src/index.ts`,
`src/local.ts`, an existing Worker configuration, a service role or a release
workflow. The existing staging and production applications keep their original
routes, bindings, credentials and configuration.

The local harness builds only the test module and the existing synthetic
runner/services from the exact locked dependency tree, then executes it in
Miniflare's local workerd. It injects six inert fixture gate values and an
ephemeral test-only token generated locally. It has no KV, D1, Durable Object,
email, service or other persistent bindings; outbound fetches are blocked. No
Cloudflare credentials, account identifiers, live messages or municipality
requests are needed. Miniflare is a development runtime, not a hardened
security sandbox or proof of the hosted Access boundary.

Only a synthetic POST to `http://127.0.0.1/__fixture/alertbaldwin` with the
ephemeral test authorization, exact explicit fixture gates and no request body
can produce the immutable fixture comparison. All other requests fail closed.
The endpoint is invoked using local dispatch, not a network service available
to the dashboard. No raw mail, replay digest, token, location-specific safety
claim or public publishing action is returned. Denial and error responses use
no-store caching and generic messages.

From a repository checkout with the exact lockfile installed, run:

```sh
npm test -- test/alert-baldwin-fixture-worker.spec.ts test/alert-baldwin-fixture-workerd.spec.ts
```

The test-only request token proves the local request boundary, not real
Cloudflare Access or Everbridge authentication. The runtime checks prove
synthetic behavior under workerd; they do not prove any installed Worker,
production network or identity's effective scope. Do not deploy this local
module, enable the deployed fixture flag, change an Access rule or reuse the
routine event identity. Before real-world evaluation, design a separately
reviewed authenticated read-only ingestion and comparison path, prove genuine
receiving-message authenticity and geographic/data freshness semantics, and
review the staging-only target, binding isolation, deployment credentials,
immutable artifact, rollback target, Access protections and negative tests.
Authorize each necessary hosted configuration or deployment separately.
