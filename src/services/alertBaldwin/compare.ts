import type { BeachFlagColor } from "../beachFlags/types";
import type { VerificationReport, VerifierId } from "../../verification/types";
import type { AlertBaldwinComparison, AlertBaldwinObservation } from "./contracts";
import { ALERT_BALDWIN_LEDGER_LIMIT, ALERT_BALDWIN_SHADOW_MAX_AGE_MS, canonicalUtcMillis, centralCalendarDay, isAlertBaldwinState, observationFreshness } from "./state";

/**
 * Trusted internal evidence only. The current municipal verifiers do not
 * establish an explicit source issuance timestamp in VerificationReport.
 * Leave sourceIssuedAt null unless the actual official source independently
 * establishes it. Neither completedAt nor API generatedAt is a substitute.
 */
export interface OfficialCityEvidence {
  report: VerificationReport;
  sourceIssuedAt: string | null;
  // Existing municipal parsers may infer false from absence. True only when
  // the source explicitly establishes purple presence or absence for all
  // represented locations; never infer this from the report boolean.
  sourcePurpleExplicit: boolean;
}

type City = AlertBaldwinComparison["cities"][number];
const CITIES: Array<{ city: City["city"]; id: VerifierId; provider: string; locations: readonly string[] }> = [
  { city: "Gulf Shores", id: "gulf-shores-flags", provider: "City of Gulf Shores", locations: ["gulf-shores-public-beach", "gulf-state-park-pavilion", "little-lagoon-pass"] },
  { city: "Orange Beach", id: "orange-beach-flags", provider: "City of Orange Beach", locations: ["cotton-bayou", "alabama-point", "florida-point"] },
];
function freshTimestamp(timestamp: number, now: number): boolean {
  return timestamp <= now && now - timestamp <= ALERT_BALDWIN_SHADOW_MAX_AGE_MS && centralCalendarDay(timestamp) === centralCalendarDay(now);
}
function parseExplicitFlag(value: unknown): { flag: BeachFlagColor; purple: boolean } | null {
  const match = typeof value === "string" ? /^(green|yellow|red|doubleRed); purple=(true|false)$/.exec(value) : null;
  return match ? { flag: match[1] as BeachFlagColor, purple: match[2] === "true" } : null;
}

function compareCity(definition: typeof CITIES[number], evidence: readonly OfficialCityEvidence[], observation: AlertBaldwinObservation, now: number): City {
  const result = (status: City["status"]): City => ({ city: definition.city, status });
  const matches = evidence.filter((item) => item?.report?.verifierId === definition.id);
  if (matches.length !== 1) return result("unavailable");
  const { report, sourceIssuedAt, sourcePurpleExplicit } = matches[0];
  const startedAt = canonicalUtcMillis(report.startedAt), completedAt = canonicalUtcMillis(report.completedAt);
  if (report.version !== 2 || startedAt === null || completedAt === null || startedAt > completedAt
    || !freshTimestamp(startedAt, now) || !freshTimestamp(completedAt, now)
    || !Array.isArray(report.checks) || report.checks.some((check) => !check || typeof check !== "object"
      || (check.name === "official_source" && check.status !== "pass"))) return result("unavailable");

  // Use only official expected values from all exact municipal locations.
  // Public actualValue, report status, and public API generatedAt never establish
  // independent municipal freshness or trigger recovery.
  const officialValues: Array<{ flag: BeachFlagColor; purple: boolean }> = [];
  for (const location of definition.locations) {
    const checks = report.checks.filter((check) => check.name === location || check.location === location);
    if (checks.length !== 1) return result("unavailable");
    const check = checks[0];
    if (check.provider !== definition.provider || check.name !== location || check.location !== location) return result("unavailable");
    const validComparisonStatus = (check.status === "pass" && check.message === "flag and purple advisory match")
      || (check.status === "fail" && (definition.id === "gulf-shores-flags"
        ? check.message === "published result differs from official source"
        : check.message === "primary_flag_mismatch" || check.message === "purple_advisory_mismatch"));
    const value = parseExplicitFlag(check.expectedValue);
    if (!validComparisonStatus || !value) return result("unavailable");
    officialValues.push(value);
  }
  if (sourceIssuedAt === null || sourceIssuedAt === undefined) return result("unconfirmed");
  const issued = canonicalUtcMillis(sourceIssuedAt);
  if (issued === null || issued > completedAt || !freshTimestamp(issued, now)) return result("unavailable");
  if (officialValues.some(({ flag, purple }) => (observation.primaryFlag !== null && observation.primaryFlag !== flag)
    || (sourcePurpleExplicit === true && observation.purpleFlag !== null && observation.purpleFlag !== purple))) return result("conflict");
  if (observation.primaryFlag === null || observation.purpleFlag === null || sourcePurpleExplicit !== true) return result("unconfirmed");
  return result("agreement");
}

/**
 * A deterministic private shadow projection, never a public flag, a provider
 * fallback or recovery signal. Compare age is provisional, not alert expiry.
 * A caller must supply a valid assessment clock; invalid clocks throw rather
 * than fabricate comparedAt. No storage, provider or public output side effects.
 */
export function compareAlertBaldwin(state: unknown, evidence: readonly OfficialCityEvidence[], now: Date): AlertBaldwinComparison {
  const clock = now.getTime();
  if (!Number.isFinite(clock)) throw new RangeError("invalid shadow comparison clock");
  const base: AlertBaldwinComparison = {
    schemaVersion: 1, mode: "shadow", source: "AlertBaldwin", status: "missing",
    coverage: "regional", primaryFlag: null, purpleFlag: null, issuedAt: null, receivedAt: null,
    comparedAt: now.toISOString(), cities: CITIES.map(({ city }) => ({ city, status: "unavailable" })),
    automaticFailoverEnabled: false,
  };
  if (state === null) return base;
  if (!isAlertBaldwinState(state) || state.seen.length >= ALERT_BALDWIN_LEDGER_LIMIT || !Array.isArray(evidence)) return { ...base, status: "invalid" };
  const observation = state.latest.observation;
  const freshness = observationFreshness(observation, now);
  if (freshness === "invalid" || (state.conflict && observationFreshness(state.conflict.observation, now) === "invalid")) return { ...base, status: "invalid" };
  const timestamped = { ...base, issuedAt: observation.issuedAt, receivedAt: observation.receivedAt };
  if (freshness === "stale" && (!state.conflict || observationFreshness(state.conflict.observation, now) === "stale")) return { ...timestamped, status: "stale" };
  if (state.conflict) return { ...timestamped, status: "conflict", cities: CITIES.map(({ city }) => ({ city, status: "unconfirmed" })) };

  const cities = CITIES.map((definition) => compareCity(definition, evidence, observation, clock));
  const status = cities.some((city) => city.status === "conflict") ? "conflict"
    : cities.every((city) => city.status === "agreement") ? "agreement" : "unconfirmed";
  return { ...timestamped, status, primaryFlag: observation.primaryFlag, purpleFlag: observation.purpleFlag, cities };
}
