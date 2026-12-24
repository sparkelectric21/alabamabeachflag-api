import type { AlertBaldwinObservation } from "./contracts";

// Conservative local shadow lifetime. It does not change any public flag age
// gate, and evidence received late or from another Central day cannot refresh it.
export const ALERT_BALDWIN_SHADOW_MAX_AGE_MS = 60 * 60 * 1_000;
// Finite local prototype only. Fail closed at capacity rather than forget replay evidence.
export const ALERT_BALDWIN_LEDGER_LIMIT = 512;
const UTC_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PRIMARY_FLAGS = new Set(["green", "yellow", "red", "doubleRed"]);
const OBSERVATION_KEYS = ["schemaVersion", "source", "coverage", "primaryFlag", "purpleFlag", "issuedAt", "receivedAt", "messageDigest"];
const centralFormatter = new Intl.DateTimeFormat("en-CA", {
	timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
});

export function canonicalUtcMillis(value: unknown): number | null {
	if (typeof value !== "string" || !UTC_ISO.test(value)) return null;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value ? timestamp : null;
}

export function centralCalendarDay(timestamp: number): string | null {
	if (!Number.isFinite(timestamp)) return null;
	const parts = centralFormatter.formatToParts(new Date(timestamp));
	const part = (type: string) => parts.find((item) => item.type === type)?.value;
	return `${part("year")}-${part("month")}-${part("day")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
	return Object.keys(value).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

// This shape check is not authentication. Only the separately authenticated,
// authorized ingress may produce observations for this reducer.
export function isAlertBaldwinObservation(value: unknown): value is AlertBaldwinObservation {
	if (!isRecord(value) || !exactKeys(value, OBSERVATION_KEYS)) return false;
	const issued = canonicalUtcMillis(value.issuedAt), received = canonicalUtcMillis(value.receivedAt);
	return value.schemaVersion === 1 && value.source === "AlertBaldwin" && value.coverage === "regional"
		&& (value.primaryFlag === null || (typeof value.primaryFlag === "string" && PRIMARY_FLAGS.has(value.primaryFlag)))
		&& (value.purpleFlag === null || typeof value.purpleFlag === "boolean")
		&& issued !== null && received !== null && issued <= received
		&& typeof value.messageDigest === "string" && /^[a-f0-9]{64}$/.test(value.messageDigest);
}

export function observationFreshness(observation: unknown, now: Date): "fresh" | "stale" | "invalid" {
	if (!isAlertBaldwinObservation(observation) || !Number.isFinite(now.getTime())) return "invalid";
	const current = now.getTime(), issued = canonicalUtcMillis(observation.issuedAt)!, received = canonicalUtcMillis(observation.receivedAt)!;
	if (received > current) return "invalid";
	if (centralCalendarDay(issued) !== centralCalendarDay(current) || centralCalendarDay(received) !== centralCalendarDay(current)
		|| current - issued > ALERT_BALDWIN_SHADOW_MAX_AGE_MS || current - received > ALERT_BALDWIN_SHADOW_MAX_AGE_MS) return "stale";
	return "fresh";
}


/** The authenticated ingress supplies both digests; neither is public output. */
export interface AlertBaldwinCandidate {
  observation: AlertBaldwinObservation;
  replayKey: string;
}
export interface AlertBaldwinState {
  schemaVersion: 1;
  latest: AlertBaldwinCandidate;
  // Preserve contradictory authenticated issuance, without overwriting latest.
  conflict: AlertBaldwinCandidate | null;
  seen: AlertBaldwinCandidate[];
}
export function isAlertBaldwinCandidate(value: unknown): value is AlertBaldwinCandidate {
  return isRecord(value) && exactKeys(value, ["observation", "replayKey"])
    && isAlertBaldwinObservation(value.observation)
    && typeof value.replayKey === "string" && /^[a-f0-9]{64}$/.test(value.replayKey);
}
function sameMeaning(left: AlertBaldwinObservation, right: AlertBaldwinObservation): boolean {
  return left.issuedAt === right.issuedAt && left.primaryFlag === right.primaryFlag && left.purpleFlag === right.purpleFlag;
}
function sameAuthenticatedMessage(left: AlertBaldwinCandidate, right: AlertBaldwinCandidate): boolean {
  return left.replayKey === right.replayKey && left.observation.messageDigest === right.observation.messageDigest
    && sameMeaning(left.observation, right.observation);
}
function sameStoredCandidate(left: AlertBaldwinCandidate, right: AlertBaldwinCandidate): boolean {
  return sameAuthenticatedMessage(left, right) && left.observation.receivedAt === right.observation.receivedAt;
}
function cloneCandidate(candidate: AlertBaldwinCandidate): AlertBaldwinCandidate {
  return { replayKey: candidate.replayKey, observation: { ...candidate.observation } };
}
export function isAlertBaldwinState(value: unknown): value is AlertBaldwinState {
  if (!isRecord(value) || !exactKeys(value, ["schemaVersion", "latest", "conflict", "seen"]) || value.schemaVersion !== 1
    || !isAlertBaldwinCandidate(value.latest) || (value.conflict !== null && !isAlertBaldwinCandidate(value.conflict))
    || !Array.isArray(value.seen) || !value.seen.length || value.seen.length > ALERT_BALDWIN_LEDGER_LIMIT
    || !value.seen.every(isAlertBaldwinCandidate)) return false;
  const latest = value.latest, seen: AlertBaldwinCandidate[] = value.seen;
  if (new Set(seen.map((item) => item.replayKey)).size !== seen.length
    || new Set(seen.map((item) => item.observation.messageDigest)).size !== seen.length
    || seen[seen.length - 1].observation.issuedAt !== latest.observation.issuedAt
    || seen.some((item, i) => i > 0 && item.observation.issuedAt <= seen[i - 1].observation.issuedAt)
    || !sameStoredCandidate(seen[seen.length - 1], latest)) return false;
  // The replay ledger never forgets its latest representative. A conflict
  // retains the contradictory candidate separately (it is never accepted).
  const conflict = value.conflict;
  return conflict === null || (conflict.observation.issuedAt >= latest.observation.issuedAt
    && !sameAuthenticatedMessage(conflict, latest)
    && (conflict.observation.issuedAt === latest.observation.issuedAt
      || seen.some((item) => item.replayKey === conflict.replayKey || item.observation.messageDigest === conflict.observation.messageDigest)));
}

export type AlertBaldwinStoreOutcome = "accepted" | "duplicate" | "outOfOrder" | "conflict" | "invalid" | "stale" | "capacity";
export interface AlertBaldwinStoreDecision {
  state: AlertBaldwinState | null;
  outcome: AlertBaldwinStoreOutcome;
}

/** Pure state transition. Requires an authenticated candidate, not raw email. */
export function reduceAlertBaldwinState(current: AlertBaldwinState | null, input: unknown, now: Date): AlertBaldwinStoreDecision {
  const unchanged = (outcome: AlertBaldwinStoreOutcome): AlertBaldwinStoreDecision => ({ state: current, outcome });
  if (!isAlertBaldwinCandidate(input) || (current !== null && !isAlertBaldwinState(current))
    || !Number.isFinite(now.getTime()) || canonicalUtcMillis(input.observation.receivedAt)! > now.getTime()) return unchanged("invalid");
  const candidate = input;
  const observation = candidate.observation;
  const freshness = observationFreshness(observation, now);
  if (current) {
    if (observationFreshness(current.latest.observation, now) === "invalid"
      || (current.conflict && observationFreshness(current.conflict.observation, now) === "invalid")) return unchanged("invalid");
    const previouslySeen = current.seen.find((item) => item.replayKey === candidate.replayKey || item.observation.messageDigest === observation.messageDigest);
    if (previouslySeen && sameAuthenticatedMessage(previouslySeen, candidate)) return unchanged("duplicate");
    // The authenticated replay key identifies issuance, not unsigned Message-ID.
    // Any differing authenticated body at the same issuance is ambiguous even
    // when the parser happened to produce the same flag values.
    if (previouslySeen || observation.issuedAt === current.latest.observation.issuedAt) {
      if (freshness === "fresh" && observation.issuedAt >= current.latest.observation.issuedAt
        && (!current.conflict || observation.issuedAt > current.conflict.observation.issuedAt)) {
        return { state: { ...current, conflict: cloneCandidate(candidate) }, outcome: "conflict" };
      }
      return unchanged("conflict");
    }
    if (observation.issuedAt < current.latest.observation.issuedAt
      || (current.conflict && observation.issuedAt <= current.conflict.observation.issuedAt)) return unchanged("outOfOrder");
  }
  if (freshness !== "fresh") return unchanged(freshness);
  if (current && current.seen.length >= ALERT_BALDWIN_LEDGER_LIMIT) return unchanged("capacity");
  const accepted = cloneCandidate(candidate);
  return { state: { schemaVersion: 1, latest: accepted, conflict: null, seen: [...(current?.seen ?? []), accepted] }, outcome: "accepted" };
}

/**
 * Future shadow storage capability. Its implementing adapter must provide an
 * atomic, serialized update (including conflict/dedup checks) and isolated,
 * durable shadow-only replay storage. Never implement with production BEACH_DATA
 * or history. No runtime adapter/binding is registered by this local feature.
 */
export interface AlertBaldwinShadowStore {
  read(): Promise<AlertBaldwinState | null>;
  transact(reducer: (current: AlertBaldwinState | null) => AlertBaldwinStoreDecision): Promise<AlertBaldwinStoreOutcome>;
}
export function ingestAlertBaldwinObservation(store: AlertBaldwinShadowStore, candidate: AlertBaldwinCandidate, now: Date): Promise<AlertBaldwinStoreOutcome> {
  return store.transact((current) => reduceAlertBaldwinState(current, candidate, now));
}
