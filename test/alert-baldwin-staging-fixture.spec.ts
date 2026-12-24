import assert from "node:assert/strict";
import { test } from "vitest";
import type { Env } from "../src/types";
import { runAlertBaldwinStagingFixture } from "../src/local/alertBaldwinStagingFixtureRunner";

// Every inspected flag and municipal report in the runner is synthetic.
// These tests never load the Worker, issue HTTP requests or access bindings.
const fixtureEnv = {
  APP_ENVIRONMENT: "staging",
  VERIFICATION_ALERT_ENVIRONMENT: "staging",
  HISTORICAL_DATA_ENVIRONMENT: "staging",
  STAGING_SYNTHETIC_FIXTURES_ENABLED: "true",
  STAGING_LIVE_PROVIDER_FETCH_ENABLED: "false",
  STAGING_EXTERNAL_EMAIL_ENABLED: "false",
};

const gates = new Set(Object.keys(fixtureEnv));
const protectedState = Object.freeze({
  flags: "fixture sentinel, not real flags",
  conditions: "fixture sentinel, not real conditions",
  events: "fixture sentinel, not real events",
  health: "fixture sentinel, not real provider health",
  history: "fixture sentinel, not real history",
  notifications: "fixture sentinel, not real notifications",
});

// Record even attempted I/O caught or suppressed by the runner. A successful
// fixture must not need access to any KV, DB, coordinator, secrets or transport.
async function withSideEffectTraps<T>(
  overrides: Record<string, unknown>,
  run: (env: Env) => Promise<T>,
): Promise<T> {
  const attempts: string[] = [];
  const blocked = (operation: string): never => {
    attempts.push(operation);
    throw new Error("protected fixture operation blocked");
  };
  const source = Object.freeze({ ...fixtureEnv, ...overrides });
  const target = new Proxy(source, {
    get(object, key, receiver) {
      if (typeof key !== "string" || !gates.has(key)) return blocked("read:" + String(key));
      return Reflect.get(object, key, receiver);
    },
    has(object, key) {
      if (typeof key !== "string" || !gates.has(key)) return blocked("has:" + String(key));
      return Reflect.has(object, key);
    },
    ownKeys() { return blocked("enumerate environment"); },
    getOwnPropertyDescriptor(object, key) {
      if (typeof key !== "string" || !gates.has(key)) return blocked("inspect:" + String(key));
      return Reflect.getOwnPropertyDescriptor(object, key);
    },
    set() { return blocked("write environment"); },
    deleteProperty() { return blocked("delete environment field"); },
    defineProperty() { return blocked("define environment field"); },
    setPrototypeOf() { return blocked("change environment prototype"); },
  });
  const fetchBefore = globalThis.fetch;
  const logBefore = console.log;
  const errorBefore = console.error;
  const warnBefore = console.warn;
  const infoBefore = console.info;
  const debugBefore = console.debug;
  const originalSentinels = JSON.stringify(protectedState);
  globalThis.fetch = (async () => blocked("network fetch")) as typeof fetch;
  console.log = () => blocked("console log");
  console.error = () => blocked("console error");
  console.warn = () => blocked("console warn");
  console.info = () => blocked("console info");
  console.debug = () => blocked("console debug");
  try {
    return await run(target as unknown as Env);
  } finally {
    globalThis.fetch = fetchBefore;
    console.log = logBefore;
    console.error = errorBefore;
    console.warn = warnBefore;
    console.info = infoBefore;
    console.debug = debugBefore;
    assert.deepEqual(attempts, [], "fixture attempted protected I/O or logging");
    assert.equal(JSON.stringify(protectedState), originalSentinels);
  }
}

const deniedEnvironments = [
  ["production", { APP_ENVIRONMENT: "production", VERIFICATION_ALERT_ENVIRONMENT: "production", HISTORICAL_DATA_ENVIRONMENT: "production" }],
  ["staging application with production verification", { VERIFICATION_ALERT_ENVIRONMENT: "production" }],
  ["staging application with production history", { HISTORICAL_DATA_ENVIRONMENT: "production" }],
  ["production application with staging verification and history", { APP_ENVIRONMENT: "production" }],
  ["missing explicit application stage", { APP_ENVIRONMENT: undefined }],
  ["missing verification stage", { VERIFICATION_ALERT_ENVIRONMENT: undefined }],
  ["missing history stage", { HISTORICAL_DATA_ENVIRONMENT: undefined }],
  ["unrecognized environment labels", { APP_ENVIRONMENT: "development", VERIFICATION_ALERT_ENVIRONMENT: "development", HISTORICAL_DATA_ENVIRONMENT: "development" }],
  ["synthetic fixtures disabled", { STAGING_SYNTHETIC_FIXTURES_ENABLED: "false" }],
  ["synthetic fixture flag missing", { STAGING_SYNTHETIC_FIXTURES_ENABLED: undefined }],
  ["synthetic fixture flag malformed", { STAGING_SYNTHETIC_FIXTURES_ENABLED: "TRUE" }],
  ["live provider flag missing", { STAGING_LIVE_PROVIDER_FETCH_ENABLED: undefined }],
  ["live provider flag enabled", { STAGING_LIVE_PROVIDER_FETCH_ENABLED: "true" }],
  ["live provider flag malformed", { STAGING_LIVE_PROVIDER_FETCH_ENABLED: "TRUE" }],
  ["external email flag missing", { STAGING_EXTERNAL_EMAIL_ENABLED: undefined }],
  ["external email flag enabled", { STAGING_EXTERNAL_EMAIL_ENABLED: "true" }],
  ["external email flag malformed", { STAGING_EXTERNAL_EMAIL_ENABLED: "yes" }],
] as const;

for (const [label, overrides] of deniedEnvironments) {
  test("synthetic staging fixture denies " + label + " without touching protected I/O", async () => {
    await withSideEffectTraps(overrides, async (env) => {
      await assert.rejects(async () => runAlertBaldwinStagingFixture(env), { message: "synthetic_fixture_mode_disabled" });
    });
  });
}

const expectedChecks = [
  "missing", "accepted", "duplicate", "same-issuance-conflict", "sticky-conflict",
  "out-of-order", "stale-candidate", "invalid-template", "invalid-auth", "stale-auth",
  "cross-central-day-auth", "newer-accepted", "unknown-purple", "primary-conflict",
  "city-unavailable", "city-source-unknown", "city-source-stale", "stale-comparison",
  "invalid-comparison",
];

const sortedKeys = (value: object) => Object.keys(value).sort();

function assertProjection(value: Awaited<ReturnType<typeof runAlertBaldwinStagingFixture>>["comparison"]) {
  assert.deepEqual(sortedKeys(value), [
    "automaticFailoverEnabled", "cities", "comparedAt", "coverage", "issuedAt",
    "mode", "primaryFlag", "purpleFlag", "receivedAt", "schemaVersion", "source", "status",
  ]);
  assert.equal(value.schemaVersion, 1);
  assert.equal(value.mode, "shadow");
  assert.equal(value.source, "AlertBaldwin");
  assert.equal(value.coverage, "regional");
  assert.equal(value.automaticFailoverEnabled, false);
  assert.ok(Number.isFinite(Date.parse(value.comparedAt)));
  assert.equal(value.purpleFlag, null, "fixture must not infer no purple advisory");
  assert.deepEqual(value.cities.map((city) => city.city), ["Gulf Shores", "Orange Beach"]);
  for (const city of value.cities) {
    assert.deepEqual(sortedKeys(city), ["city", "status"]);
    assert.ok(["agreement", "conflict", "unavailable", "unconfirmed"].includes(city.status));
  }
}

test("synthetic staging fixture repeats stable safe comparison outputs and all real scenario checks", async () => {
  const first = await withSideEffectTraps({}, runAlertBaldwinStagingFixture);
  const second = await withSideEffectTraps({}, runAlertBaldwinStagingFixture);
  assert.deepEqual(second, first);
  assert.deepEqual(sortedKeys(first), [
    "automaticFailoverEnabled", "checks", "comparison", "comparisonOnly", "comparisons",
    "fixtureOnly", "mode", "passed", "schemaVersion",
  ]);
  assert.equal(first.schemaVersion, 1);
  assert.equal(first.mode, "synthetic-staging-only");
  assert.equal(first.fixtureOnly, true);
  assert.equal(first.comparisonOnly, true);
  assert.equal(first.automaticFailoverEnabled, false);
  assert.equal(first.passed, true);
  assert.deepEqual(first.checks, expectedChecks.map((name) => ({ name, passed: true })));

  const actual = first.comparison;
  assertProjection(actual);
  assert.equal(actual.status, "unconfirmed");
  assert.equal(actual.comparedAt, "2030-01-02T13:30:00.000Z");
  assert.equal(actual.issuedAt, "2030-01-02T13:20:00.000Z");
  assert.equal(actual.receivedAt, "2030-01-02T13:25:00.000Z");
  assert.equal(actual.primaryFlag, "yellow");
  assert.deepEqual(actual.cities.map((city) => city.status), ["unconfirmed", "unconfirmed"]);

  assert.deepEqual(sortedKeys(first.comparisons), ["cityConflict", "cityUnavailable", "invalid", "missing", "replayConflict", "stale"]);
  const { missing, replayConflict, cityConflict, cityUnavailable, stale, invalid } = first.comparisons;
  for (const result of Object.values(first.comparisons)) assertProjection(result);
  assert.equal(missing.status, "missing");
  assert.equal(replayConflict.status, "conflict");
  assert.equal(cityConflict.status, "conflict");
  assert.equal(cityUnavailable.status, "unconfirmed");
  assert.equal(stale.status, "stale");
  assert.equal(invalid.status, "invalid");
  for (const result of [missing, replayConflict, stale, invalid]) {
    assert.equal(result.primaryFlag, null, result.status + " must hold primary color");
  }
  assert.deepEqual(missing.cities.map((city) => city.status), ["unavailable", "unavailable"]);
  assert.deepEqual(replayConflict.cities.map((city) => city.status), ["unconfirmed", "unconfirmed"]);
  assert.deepEqual(cityConflict.cities.map((city) => city.status), ["unconfirmed", "conflict"]);
  assert.deepEqual(cityUnavailable.cities.map((city) => city.status), ["unconfirmed", "unavailable"]);
  assert.deepEqual(stale.cities.map((city) => city.status), ["unavailable", "unavailable"]);
  assert.deepEqual(invalid.cities.map((city) => city.status), ["unavailable", "unavailable"]);
  for (const result of [missing, invalid]) {
    assert.equal(result.issuedAt, null);
    assert.equal(result.receivedAt, null);
  }
  assert.equal(replayConflict.issuedAt, "2030-01-02T13:10:00.000Z");
  assert.equal(replayConflict.receivedAt, "2030-01-02T13:15:00.000Z");
  for (const result of [cityConflict, cityUnavailable, stale]) {
    assert.equal(result.issuedAt, actual.issuedAt);
    assert.equal(result.receivedAt, actual.receivedAt);
  }
  assert.equal(stale.comparedAt, "2030-01-02T14:21:00.000Z");
  assert.equal(cityConflict.primaryFlag, "yellow");
  assert.equal(cityUnavailable.primaryFlag, "yellow");

  const json = JSON.stringify(first);
  assert.doesNotMatch(json, /@|https?:|messageDigest|replayKey|rawSha256|bodySha256|messageId|authorization|(?:[a-f0-9]{64})|<img|click here|DKIM-Signature|authentication-results/i);
});

test("fixture does not accept an injected protected binding or read secret environment data", async () => {
  const result = await withSideEffectTraps({
    BEACH_DATA: protectedState, HISTORICAL_DATA: protectedState,
    REFRESH_COORDINATOR: protectedState, VERIFICATION_COORDINATOR: protectedState,
    ADMIN_TOKEN: "fixture-secret-never-read",
  }, runAlertBaldwinStagingFixture);
  assert.equal(result.passed, true);
  assert.doesNotMatch(JSON.stringify(result), /fixture-secret-never-read|fixture sentinel/);
});

test("concurrent runs are isolated and do not accumulate a replay ledger across fixture runs", async () => {
  const [a, b] = await withSideEffectTraps({}, (env) => Promise.all([
    runAlertBaldwinStagingFixture(env),
    runAlertBaldwinStagingFixture(env),
  ]));
  assert.deepEqual(a, b);
  assert.equal(a.checks.length, expectedChecks.length);
});
