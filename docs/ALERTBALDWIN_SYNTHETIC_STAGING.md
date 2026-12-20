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
