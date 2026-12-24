import assert from "node:assert/strict";
import { compareAlertBaldwin, type OfficialCityEvidence } from "../src/services/alertBaldwin/compare";
import {
  ALERT_BALDWIN_LEDGER_LIMIT, type AlertBaldwinCandidate, type AlertBaldwinState,
  type AlertBaldwinShadowStore, type AlertBaldwinStoreDecision, ingestAlertBaldwinObservation,
  isAlertBaldwinState, reduceAlertBaldwinState,
} from "../src/services/alertBaldwin/state";
import type { AlertBaldwinObservation } from "../src/services/alertBaldwin/contracts";
import type { VerifierId } from "../src/verification/types";

const now = new Date("2026-12-20T13:30:00.000Z");
const at = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString();
const hex = (value: number) => value.toString(16).padStart(64, "0");
const candidate = (id = 1, extra: Partial<AlertBaldwinObservation> = {}, replayKey = hex(id)): AlertBaldwinCandidate => ({
  replayKey, observation: {
    schemaVersion: 1, source: "AlertBaldwin", coverage: "regional", primaryFlag: "yellow", purpleFlag: null,
    issuedAt: at(-10_000), receivedAt: at(-5_000), messageDigest: hex(id + 10000), ...extra,
  },
});
const initial = (item = candidate(), clock = now) => {
  const result = reduceAlertBaldwinState(null, item, clock);
  assert.equal(result.outcome, "accepted");
  assert.ok(result.state);
  return result.state;
};
const official = (verifierId: VerifierId, value = "yellow; purple=false", extra: Partial<OfficialCityEvidence> = {}): OfficialCityEvidence => {
  const gulf = verifierId === "gulf-shores-flags";
  const locations = gulf ? ["gulf-shores-public-beach", "gulf-state-park-pavilion", "little-lagoon-pass"] : ["cotton-bayou", "alabama-point", "florida-point"];
  return {
    sourceIssuedAt: at(-30_000), sourcePurpleExplicit: true,
    report: {
      version: 2, verifierId, slot: "2026-12-20T07", startedAt: at(-20_000), completedAt: at(-10_000), status: "pass",
      checks: locations.map((location) => ({
        name: location, location, provider: gulf ? "City of Gulf Shores" : "City of Orange Beach",
        status: "pass", message: "flag and purple advisory match", expectedValue: value, actualValue: value,
      })),
    }, ...extra,
  };
};
const officialBoth = () => [official("gulf-shores-flags"), official("orange-beach-flags")];
const full = () => initial(candidate(1, { purpleFlag: false }));
const project = (state: unknown, evidence: OfficialCityEvidence[] = officialBoth(), clock = now) => {
  const result = compareAlertBaldwin(state, evidence, clock);
  assert.equal(result.automaticFailoverEnabled, false);
  assert.equal(result.coverage, "regional");
  assert.equal(result.mode, "shadow");
  assert.equal(result.cities.length, 2);
  assert.equal(JSON.stringify(result).includes("messageDigest"), false);
  assert.equal(JSON.stringify(result).includes("replayKey"), false);
  return result;
};

export const compareStateCases: Array<[string, () => void | Promise<void>]> = [
  ["missing evidence is never public or agreement", () => {
    const result = project(null);
    assert.equal(result.status, "missing"); assert.equal(result.primaryFlag, null);
    assert.ok(result.cities.every((city) => city.status === "unavailable"));
  }],
  ["agreement needs explicit source and alert primary and purple at all locations", () => {
    assert.equal(project(full()).status, "agreement");
    assert.equal(project(initial()).status, "unconfirmed");
    assert.equal(project(initial()).purpleFlag, null);
  }],
  ["regional evidence cannot substitute for unavailable city", () => {
    const result = project(full(), [official("gulf-shores-flags")]);
    assert.equal(result.status, "unconfirmed");
    assert.deepEqual(result.cities.map((city) => city.status), ["agreement", "unavailable"]);
  }],
  ["official generatedAt/completedAt never substitutes for source issue time", () => {
    const result = project(full(), [official("gulf-shores-flags", undefined, { sourceIssuedAt: null }), official("orange-beach-flags")]);
    assert.equal(result.status, "unconfirmed");
    assert.equal(result.cities[0].status, "unconfirmed");
  }],
  ["municipal purple inferred from absence remains unconfirmed", () => {
    const evidence = [official("gulf-shores-flags", "yellow; purple=false", { sourcePurpleExplicit: false }), official("orange-beach-flags", "yellow; purple=false", { sourcePurpleExplicit: false })];
    const result = project(initial(candidate(1, { purpleFlag: true })), evidence);
    assert.equal(result.status, "unconfirmed");
  }],
  ["known primary mismatch is conflict despite unknown alert purple", () => {
    const result = project(initial(), [official("gulf-shores-flags", "red; purple=false"), official("orange-beach-flags")]);
    assert.equal(result.status, "conflict");
    assert.equal(result.cities[0].status, "conflict");
  }],
  ["explicit purple mismatch is conflict", () => {
    assert.equal(project(full(), [official("gulf-shores-flags", "yellow; purple=true"), official("orange-beach-flags")]).status, "conflict");
  }],
  ["compares independent expected value, not public value, without changing report health", () => {
    const city = official("gulf-shores-flags");
    city.report.status = "fail";
    for (const check of city.report.checks) {
      check.status = "fail"; check.message = "published result differs from official source"; check.actualValue = "red; purple=false";
    }
    const before = JSON.stringify(city);
    assert.equal(project(full(), [city, official("orange-beach-flags")]).status, "agreement");
    assert.equal(JSON.stringify(city), before); assert.equal(city.report.status, "fail");
  }],
  ["wrong provider, missing location, duplicate check or report cannot agree", () => {
    const wrong = official("gulf-shores-flags"); wrong.report.checks[0].provider = "Baldwin County";
    const missing = official("gulf-shores-flags"); missing.report.checks.pop();
    const duplicate = official("gulf-shores-flags"); duplicate.report.checks.push({ ...duplicate.report.checks[0] });
    for (const city of [wrong, missing, duplicate]) {
      assert.equal(project(full(), [city, official("orange-beach-flags")]).cities[0].status, "unavailable");
    }
    assert.equal(project(full(), [official("gulf-shores-flags"), ...officialBoth()]).cities[0].status, "unavailable");
  }],
  ["invalid official flag or absent explicit purple cannot become false", () => {
    for (const value of ["yellow", "yellow; purple=unknown", "yellow; purple=False", "purple; purple=true", "yellow; purple=false; other=1"]) {
      assert.equal(project(full(), [official("gulf-shores-flags", value), official("orange-beach-flags")]).cities[0].status, "unavailable");
    }
  }],
  ["stale/future/invalid official issuance fails closed", () => {
    for (const sourceIssuedAt of [at(-3_600_001), at(1), "2026-12-20", "2026-02-30T13:00:00.000Z"]) {
      assert.equal(project(full(), [official("gulf-shores-flags", undefined, { sourceIssuedAt }), official("orange-beach-flags")]).cities[0].status, "unavailable");
    }
  }],
  ["official source failure cannot be replaced by location expected value", () => {
    const city = official("gulf-shores-flags");
    city.report.checks.push({ name: "official_source", status: "fail", message: "upstream unavailable" });
    assert.equal(project(full(), [city, official("orange-beach-flags")]).cities[0].status, "unavailable");
  }],
  ["duplicate authenticated content ignores later receipt time", () => {
    const state = initial(); const duplicate = { ...state.latest, observation: { ...state.latest.observation, receivedAt: now.toISOString() } };
    const result = reduceAlertBaldwinState(state, duplicate, now);
    assert.equal(result.outcome, "duplicate"); assert.equal(result.state, state);
    assert.equal(result.state?.latest.observation.receivedAt, at(-5_000));
  }],
  ["same issuance different digest is sticky conflict even with same parsed flags", () => {
    const state = initial(); const input = candidate(9, {}, state.latest.replayKey);
    const result = reduceAlertBaldwinState(state, input, now);
    assert.equal(result.outcome, "conflict"); assert.ok(result.state?.conflict); assert.ok(isAlertBaldwinState(result.state));
    assert.equal(project(result.state).status, "conflict"); assert.equal(project(result.state).primaryFlag, null);
    const originalReplay = reduceAlertBaldwinState(result.state, state.latest, now);
    assert.equal(originalReplay.outcome, "duplicate"); assert.equal(project(originalReplay.state).status, "conflict");
    const corrected = reduceAlertBaldwinState(result.state, candidate(2, { issuedAt: at(-9_000) }), now);
    assert.equal(corrected.outcome, "accepted"); assert.equal(corrected.state?.conflict, null);
  }],
  ["older unique message and older authenticated replay cannot overwrite newest", () => {
    const first = initial();
    const newState = reduceAlertBaldwinState(first, candidate(2, { issuedAt: at(-9_000) }), now).state;
    assert.ok(newState);
    assert.equal(reduceAlertBaldwinState(newState, candidate(3, { issuedAt: at(-11_000) }), now).outcome, "outOfOrder");
    assert.equal(reduceAlertBaldwinState(newState, first.latest, now).outcome, "duplicate");
    const oldConflict = reduceAlertBaldwinState(newState, candidate(4, {}, first.latest.replayKey), now);
    assert.equal(oldConflict.outcome, "conflict"); assert.equal(oldConflict.state, newState);
  }],
  ["future receipt, issue after receipt, malformed digest or replay key rejected", () => {
    for (const invalid of [
      candidate(1, { receivedAt: at(1) }), candidate(1, { issuedAt: at(-1) }),
      candidate(1, { messageDigest: "raw-wire-id" }), candidate(1, {}, "raw-message-id"),
      candidate(1, { issuedAt: "2026-12-20T13:29:50Z" }),
    ]) assert.equal(reduceAlertBaldwinState(null, invalid, now).outcome, "invalid");
  }],
  ["stale and late arrival cannot refresh old issuance", () => {
    const delayed = candidate(1, { issuedAt: at(-3_600_001), receivedAt: at(-2) });
    assert.equal(reduceAlertBaldwinState(null, delayed, now).outcome, "stale");
    const state = initial();
    const result = project(state, officialBoth(), new Date(now.getTime() + 3_600_001));
    assert.equal(result.status, "stale"); assert.equal(result.primaryFlag, null);
    assert.ok(result.cities.every((item) => item.status === "unavailable"));
  }],
  ["Central midnight rollover and DST are based on calendar day", () => {
    const afterMidnight = new Date("2026-12-20T06:00:10.000Z");
    const prior = candidate(1, { issuedAt: "2026-12-20T05:59:55.000Z", receivedAt: "2026-12-20T06:00:00.000Z" });
    assert.equal(reduceAlertBaldwinState(null, prior, afterMidnight).outcome, "stale");
    const afterDstMidnight = new Date("2026-07-01T05:00:10.000Z");
    const priorDst = candidate(1, { issuedAt: "2026-07-01T04:59:55.000Z", receivedAt: "2026-07-01T05:00:00.000Z" });
    assert.equal(reduceAlertBaldwinState(null, priorDst, afterDstMidnight).outcome, "stale");
  }],
  ["corrupt state, future persisted timestamps and invalid assessment time fail closed", () => {
    const state = full();
    assert.equal(project({ ...state, seen: [] }).status, "invalid");
    assert.equal(project(state, officialBoth(), new Date(now.getTime() - 9_000)).status, "invalid");
    assert.throws(() => compareAlertBaldwin(state, officialBoth(), new Date(NaN)), RangeError);
  }],
  ["finite ledger never evicts accepted replay keys and capacity projects invalid", () => {
    let state: AlertBaldwinState | null = null;
    const start = now.getTime() - 30_000;
    for (let i = 0; i < ALERT_BALDWIN_LEDGER_LIMIT; i++) {
      const result: AlertBaldwinStoreDecision = reduceAlertBaldwinState(state, candidate(i + 1, { issuedAt: new Date(start + i).toISOString() }), now);
      assert.equal(result.outcome, "accepted"); assert.ok(result.state); state = result.state;
    }
    assert.ok(state);
    assert.equal(state.seen.length, ALERT_BALDWIN_LEDGER_LIMIT);
    assert.equal(reduceAlertBaldwinState(state, state.seen[0], now).outcome, "duplicate");
    const overflow = reduceAlertBaldwinState(state, candidate(999, { issuedAt: at(-10_000) }), now);
    assert.equal(overflow.outcome, "capacity"); assert.equal(overflow.state, state);
    assert.equal(project(state).status, "invalid");
  }],
  ["test-only in-memory serial transaction prevents duplicate concurrent acceptance", async () => {
    // Test adapter only: no Worker, KV, D1, production store or route receives it.
    class MemoryStore implements AlertBaldwinShadowStore {
      private state: AlertBaldwinState | null = null;
      private queue = Promise.resolve();
      async read() { return this.state ? structuredClone(this.state) : null; }
      transact(reducer: (state: AlertBaldwinState | null) => AlertBaldwinStoreDecision) {
        const task = this.queue.then(() => {
          const result = reducer(this.state);
          this.state = result.state ? structuredClone(result.state) : null;
          return result.outcome;
        });
        this.queue = task.then(() => undefined);
        return task;
      }
    }
    const store = new MemoryStore(), item = candidate();
    assert.deepEqual(await Promise.all([ingestAlertBaldwinObservation(store, item, now), ingestAlertBaldwinObservation(store, item, now)]), ["accepted", "duplicate"]);
    assert.deepEqual(await Promise.all([ingestAlertBaldwinObservation(store, candidate(2, {}, item.replayKey), now), ingestAlertBaldwinObservation(store, item, now)]), ["conflict", "duplicate"]);
    assert.equal(project(await store.read()).status, "conflict");
  }],
];
