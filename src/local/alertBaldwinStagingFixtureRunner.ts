/**
 * Local synthetic fixture runner only. No live MIME parser, receiving-MX
 * authentication, provider adapter, storage binding, or public flag output.
 * The returned envelope is deliberately distinct from a live dashboard payload.
 */
import type { Env } from "../types";
import { runtimeEnvironment } from "../config/stagingIsolation";
import { sha256Hex, type AlertBaldwinAuthPolicy, type AlertBaldwinTrustedAttestation } from "../services/alertBaldwin/auth";
import { compareAlertBaldwin, type OfficialCityEvidence } from "../services/alertBaldwin/compare";
import type { AlertBaldwinComparison } from "../services/alertBaldwin/contracts";
import { ingestAlertBaldwinRawMail, type AlertBaldwinIngestResult, type ParsedAlertBaldwinMime } from "../services/alertBaldwin/ingest";
import {
  ingestAlertBaldwinObservation, type AlertBaldwinShadowStore, type AlertBaldwinState,
  type AlertBaldwinStoreDecision, type AlertBaldwinStoreOutcome,
} from "../services/alertBaldwin/state";

const RECIPIENT = "fixture@alerts.test";
const ENVELOPE_FROM = "synthetic@transport.test";
// The input parser requires this exact observed identity; this does not
// represent actual mail from the provider or a real DKIM/DMARC assertion.
const FROM = "noreply@everbridge.net";
const SUBJECT = "Today's Beach Flags";
const ORGANIZATION = "synthetic-baldwin-fixture-tenant";
const SIGNER = "everbridge.net";
const POLICY: AlertBaldwinAuthPolicy = Object.freeze({
  mode: "synthetic-test-only", expectedRecipient: RECIPIENT, expectedFrom: FROM,
  expectedSubject: SUBJECT, expectedOrganizationId: ORGANIZATION, expectedSignerDomain: SIGNER,
  maxAgeMs: 6 * 60 * 60 * 1000,
});
const YELLOW = "Today's beach flags are Yellow Flag, Moderate Surf & Currents.";
const RED = "Today's beach flags are Single Red Flag, High Hazard & Strong Rip Currents.";
const clock = (time: string) => new Date(`2030-01-02T${time}:00.000Z`);
const iso = (time: string) => clock(time).toISOString();
const ASSESSMENT_CLOCK = "13:30";

interface FixedMailFixture {
  readonly raw: Uint8Array;
  readonly mime: ParsedAlertBaldwinMime;
  readonly expectedBody: string;
  readonly rawDate: string;
  readonly issuedAt: string;
  readonly attest: boolean;
}

/** Construct only the private, hard-coded fixtures below; this is NOT a MIME
 * parser. The synthetic adapter accepts exactly the fixture bytes and refuses
 * any other raw input. Proof hashes bind independently to the expected fixture,
 * not to attacker-chosen bytes or claims provided to the verifier callback.
 */
function fixedFixture(
  label: string, rawDate: string, issuedAt: string, body: string, attest = true,
): FixedMailFixture {
  const headers = [
    { key: "From", value: `AlertBaldwin <${FROM}>` },
    { key: "To", value: RECIPIENT },
    { key: "Subject", value: SUBJECT },
    { key: "Date", value: rawDate },
    { key: "Message-ID", value: `<${label}@fixture.test>` },
    { key: "X-Synthetic-Fixture", value: label },
    { key: "Content-Type", value: "text/plain; charset=utf-8" },
  ];
  if (!attest) {
    // Include a spoofed claim in the synthetic raw mail; never read it to
    // produce a proof. Verification must fail in the absence of our fixture.
    headers.push({ key: "Authentication-Results", value: "synthetic.test; dkim=pass; dmarc=pass" });
  }
  return {
    raw: new TextEncoder().encode(headers.map(({ key, value }) => `${key}: ${value}`).join("\r\n") + "\r\n\r\n" + body),
    mime: {
      from: { name: "AlertBaldwin", address: FROM }, to: [{ address: RECIPIENT }],
      subject: SUBJECT, date: issuedAt, messageId: `<${label}@fixture.test>`,
      text: body, headers, attachments: [],
    },
    expectedBody: body, rawDate, issuedAt, attest,
  };
}

function fixtureSet() {
  const date = (time: string) => `Wed, 02 Jan 2030 ${time}:00 +0000`;
  return {
    first: fixedFixture("first", date("13:10"), iso("13:10"), YELLOW),
    duplicate: fixedFixture("duplicate-transport-id", date("13:10"), iso("13:10"), YELLOW),
    contradiction: fixedFixture("contradiction", date("13:10"), iso("13:10"), RED),
    older: fixedFixture("older", date("13:05"), iso("13:05"), RED),
    stale: fixedFixture("stale-candidate", date("12:10"), iso("12:10"), YELLOW),
    invalidTemplate: fixedFixture("invalid-template", date("13:19"), iso("13:19"), "Unrecognized synthetic body."),
    invalidAuth: fixedFixture("invalid-auth", date("13:19"), iso("13:19"), YELLOW, false),
    staleAuth: fixedFixture("stale-auth", date("06:10"), iso("06:10"), YELLOW),
    previousDay: fixedFixture("cross-central-day", date("05:55"), iso("05:55"), YELLOW),
    newer: fixedFixture("newer", date("13:20"), iso("13:20"), YELLOW),
  };
}

function exactBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

async function ingestFixedMail(fixture: FixedMailFixture, receipt: Date): Promise<AlertBaldwinIngestResult> {
  // Build a proof from the fixture before invoking the independent candidate
  // parser/authorizer. Attestation booleans simulate the verifier interface;
  // none imply real network delivery, DKIM, DMARC, or organization verification.
  const proof: AlertBaldwinTrustedAttestation | null = fixture.attest ? {
    provenance: "synthetic-trusted-verifier",
    directReceivingMxVerified: true, dkimVerified: true, dmarcAligned: true,
    allRequiredHeadersBound: true, fullBodyBound: true, mimeSelectionBound: true,
    tenantIdentityBound: true, signerDomain: SIGNER, organizationId: ORGANIZATION,
    rawSha256: await sha256Hex(fixture.raw), bodySha256: await sha256Hex(fixture.expectedBody),
    signedFrom: FROM, signedTo: RECIPIENT, signedSubject: SUBJECT, signedDate: fixture.rawDate,
    envelopeFrom: ENVELOPE_FROM, envelopeTo: RECIPIENT,
  } : null;
  return ingestAlertBaldwinRawMail({
    raw: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(fixture.raw.slice()); controller.close(); } }),
    rawSize: fixture.raw.length, envelopeFrom: ENVELOPE_FROM, envelopeTo: RECIPIENT,
  }, {
    policy: POLICY,
    parseMime: async (raw) => {
      if (!exactBytes(raw, fixture.raw)) throw new Error("synthetic_fixture_mismatch");
      return structuredClone(fixture.mime);
    },
    verifyAuth: async (input) => proof && exactBytes(input.raw, fixture.raw)
      && input.envelopeFrom === ENVELOPE_FROM && input.envelopeTo === RECIPIENT
      && input.from === FROM && input.to === RECIPIENT && input.subject === SUBJECT
      && input.date === fixture.issuedAt && input.rawDate === fixture.rawDate
      && input.bodyText === fixture.expectedBody ? { ...proof } : null,
  }, receipt);
}

/** Per-run, serialized, copy-isolated transaction adapter. Not durable storage
 * and not a production atomicity assertion. No actual binding is accessed.
 */
class InMemoryFixtureStore implements AlertBaldwinShadowStore {
  private state: AlertBaldwinState | null = null;
  private pending: Promise<void> = Promise.resolve();

  async read(): Promise<AlertBaldwinState | null> {
    await this.pending;
    return structuredClone(this.state);
  }

  transact(reducer: (current: AlertBaldwinState | null) => AlertBaldwinStoreDecision): Promise<AlertBaldwinStoreOutcome> {
    const result = this.pending.then(() => {
      const decision = reducer(structuredClone(this.state));
      this.state = structuredClone(decision.state);
      return decision.outcome;
    });
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }
}

async function applyFixture(store: AlertBaldwinShadowStore, fixture: FixedMailFixture, receipt: Date): Promise<AlertBaldwinStoreOutcome> {
  const result = await ingestFixedMail(fixture, receipt);
  if (!result.ok) throw new Error("synthetic_fixture_unexpected_ingest_rejection");
  return ingestAlertBaldwinObservation(store, { observation: result.observation, replayKey: result.replayKey }, receipt);
}

// Independent synthetic municipal fixtures. Nothing here is retrieved or
// derived from the regional alert, public API generatedAt, or receipt clock.
// The stated source time and explicit-purple provenance are deliberately
// invented fixture inputs, not claims about actual municipal reporting.
function municipalEvidence(
  city: "Gulf Shores" | "Orange Beach",
  expectedValue: "yellow; purple=false" | "red; purple=false",
  sourceIssuedAt: string | null = iso("13:12"),
): OfficialCityEvidence {
  const gulf = city === "Gulf Shores";
  const locations = gulf
    ? ["gulf-shores-public-beach", "gulf-state-park-pavilion", "little-lagoon-pass"]
    : ["cotton-bayou", "alabama-point", "florida-point"];
  return {
    sourceIssuedAt, sourcePurpleExplicit: true,
    report: {
      version: 2, verifierId: gulf ? "gulf-shores-flags" : "orange-beach-flags",
      slot: "synthetic-fixture", startedAt: iso("13:16"), completedAt: iso("13:17"),
      status: "pass",
      checks: locations.map((location) => ({
        name: location, location, provider: `City of ${city}`, status: "pass",
        message: "flag and purple advisory match", expectedValue, actualValue: expectedValue,
      })),
    },
  };
}

const CHECK_NAMES = [
  "missing", "accepted", "duplicate", "same-issuance-conflict", "sticky-conflict",
  "out-of-order", "stale-candidate", "invalid-template", "invalid-auth", "stale-auth",
  "cross-central-day-auth", "newer-accepted", "unknown-purple", "primary-conflict",
  "city-unavailable", "city-source-unknown", "city-source-stale", "stale-comparison", "invalid-comparison",
] as const;
type CheckName = typeof CHECK_NAMES[number];
type FixtureCheck = { name: CheckName; passed: true };

export interface AlertBaldwinStagingFixtureResult {
  schemaVersion: 1;
  mode: "synthetic-staging-only";
  fixtureOnly: true;
  comparisonOnly: true;
  automaticFailoverEnabled: false;
  passed: true;
  /** For intentional local fixture rendering only, not live response merging. */
  comparison: AlertBaldwinComparison;
  comparisons: Record<"missing" | "replayConflict" | "cityConflict" | "cityUnavailable" | "stale" | "invalid", AlertBaldwinComparison>;
  checks: readonly FixtureCheck[];
}

// Only these inert scalar values may enter the fixture runner. No application
// storage, transport, credentials, or provider bindings are in its contract.
export type AlertBaldwinFixtureEnvironment = Pick<Env,
  "APP_ENVIRONMENT" | "VERIFICATION_ALERT_ENVIRONMENT" | "HISTORICAL_DATA_ENVIRONMENT"
  | "STAGING_SYNTHETIC_FIXTURES_ENABLED" | "STAGING_LIVE_PROVIDER_FETCH_ENABLED"
  | "STAGING_EXTERNAL_EMAIL_ENABLED"
>;

export function alertBaldwinFixtureEnvironmentAllowed(env: AlertBaldwinFixtureEnvironment): boolean {
  return runtimeEnvironment(env) === "staging"
    && env.STAGING_SYNTHETIC_FIXTURES_ENABLED === "true"
    && env.STAGING_LIVE_PROVIDER_FETCH_ENABLED === "false"
    && env.STAGING_EXTERNAL_EMAIL_ENABLED === "false";
}

/** No external input beyond the deployment labels and explicit fixture gate.
 * Never call from a deployed Worker route or a live dashboard integration.
 * Results are fixed-clock synthetic comparisons, with no raw mail or digests.
 */
export async function runAlertBaldwinStagingFixture(env: AlertBaldwinFixtureEnvironment): Promise<AlertBaldwinStagingFixtureResult> {
  if (!alertBaldwinFixtureEnvironmentAllowed(env)) {
    throw new Error("synthetic_fixture_mode_disabled");
  }

  const fixtures = fixtureSet();
  const store = new InMemoryFixtureStore();
  const checks: FixtureCheck[] = [];
  const check = (name: CheckName, passed: boolean) => {
    if (!passed) throw new Error(`synthetic_alert_baldwin_check_failed:${name}`);
    checks.push({ name, passed: true });
  };
  const cityBoth = [municipalEvidence("Gulf Shores", "yellow; purple=false"), municipalEvidence("Orange Beach", "yellow; purple=false")];
  const project = (state: unknown, evidence = cityBoth, now = clock(ASSESSMENT_CLOCK)) => compareAlertBaldwin(state, evidence, now);

  const missing = project(await store.read());
  check("missing", missing.status === "missing" && missing.primaryFlag === null && missing.cities.every((city) => city.status === "unavailable"));

  // Two concurrent deliveries with different unsigned transport identifiers and
  // identical authenticated issuance must serialize to precisely one acceptance.
  const concurrentFirst = await Promise.all([
    applyFixture(store, fixtures.first, clock("13:15")),
    applyFixture(store, fixtures.duplicate, clock("13:15")),
  ]);
  const initial = await store.read();
  check("accepted", concurrentFirst.filter((outcome) => outcome === "accepted").length === 1
    && concurrentFirst.filter((outcome) => outcome === "duplicate").length === 1
    && initial?.latest.observation.primaryFlag === "yellow"
    && initial.latest.observation.purpleFlag === null && initial.seen.length === 1
    && initial.latest.observation.receivedAt === iso("13:15"));

  const duplicate = await applyFixture(store, fixtures.duplicate, clock("13:16"));
  check("duplicate", duplicate === "duplicate" && JSON.stringify(await store.read()) === JSON.stringify(initial));

  const conflict = await applyFixture(store, fixtures.contradiction, clock("13:17"));
  const conflicted = await store.read();
  const replayConflict = project(conflicted);
  check("same-issuance-conflict", conflict === "conflict" && conflicted?.conflict?.observation.primaryFlag === "red"
    && conflicted.latest.observation.primaryFlag === "yellow" && conflicted.seen.length === 1
    && replayConflict.status === "conflict" && replayConflict.primaryFlag === null);

  const repeat = await applyFixture(store, fixtures.first, clock("13:18"));
  check("sticky-conflict", repeat === "duplicate" && JSON.stringify(await store.read()) === JSON.stringify(conflicted));

  const outOfOrder = await applyFixture(store, fixtures.older, clock("13:19"));
  check("out-of-order", outOfOrder === "outOfOrder" && JSON.stringify(await store.read()) === JSON.stringify(conflicted));

  const emptyStore = new InMemoryFixtureStore();
  const staleCandidate = await applyFixture(emptyStore, fixtures.stale, clock(ASSESSMENT_CLOCK));
  check("stale-candidate", staleCandidate === "stale" && await emptyStore.read() === null);

  const invalidTemplate = await ingestFixedMail(fixtures.invalidTemplate, clock(ASSESSMENT_CLOCK));
  check("invalid-template", !invalidTemplate.ok && invalidTemplate.reason === "template_unrecognized");

  const invalidAuth = await ingestFixedMail(fixtures.invalidAuth, clock(ASSESSMENT_CLOCK));
  check("invalid-auth", !invalidAuth.ok && invalidAuth.reason === "authentication_failed" && invalidAuth.authReason === "auth_proof_invalid");

  const staleAuth = await ingestFixedMail(fixtures.staleAuth, clock(ASSESSMENT_CLOCK));
  check("stale-auth", !staleAuth.ok && staleAuth.reason === "authentication_failed" && staleAuth.authReason === "auth_stale");

  // The ten-minute-old issue is from yesterday in America/Chicago.
  const crossDay = await ingestFixedMail(fixtures.previousDay, clock("06:05"));
  check("cross-central-day-auth", !crossDay.ok && crossDay.reason === "authentication_failed" && crossDay.authReason === "auth_stale");

  const newer = await applyFixture(store, fixtures.newer, clock("13:25"));
  const final = await store.read();
  check("newer-accepted", newer === "accepted" && final?.conflict === null
    && final.latest.observation.issuedAt === iso("13:20") && final.latest.observation.receivedAt === iso("13:25")
    && final.seen.length === 2);

  const comparison = project(final);
  check("unknown-purple", comparison.status === "unconfirmed" && comparison.primaryFlag === "yellow" && comparison.purpleFlag === null
    && comparison.cities.every((city) => city.status === "unconfirmed"));

  const cityConflict = project(final, [municipalEvidence("Gulf Shores", "yellow; purple=false"), municipalEvidence("Orange Beach", "red; purple=false")]);
  check("primary-conflict", cityConflict.status === "conflict" && cityConflict.purpleFlag === null
    && cityConflict.cities[0].status === "unconfirmed" && cityConflict.cities[1].status === "conflict");

  const cityUnavailable = project(final, [municipalEvidence("Gulf Shores", "yellow; purple=false")]);
  check("city-unavailable", cityUnavailable.status === "unconfirmed"
    && cityUnavailable.cities[0].status === "unconfirmed" && cityUnavailable.cities[1].status === "unavailable");

  const unknownSource = project(final, [municipalEvidence("Gulf Shores", "red; purple=false", null), municipalEvidence("Orange Beach", "yellow; purple=false")]);
  check("city-source-unknown", unknownSource.status === "unconfirmed" && unknownSource.cities.every((city) => city.status === "unconfirmed"));

  const staleSource = project(final, [municipalEvidence("Gulf Shores", "red; purple=false", iso("12:00")), municipalEvidence("Orange Beach", "yellow; purple=false")]);
  check("city-source-stale", staleSource.status === "unconfirmed" && staleSource.cities[0].status === "unavailable" && staleSource.cities[1].status === "unconfirmed");

  const stale = project(final, cityBoth, clock("14:21"));
  check("stale-comparison", stale.status === "stale" && stale.primaryFlag === null && stale.cities.every((city) => city.status === "unavailable"));

  const invalid = project({ schemaVersion: 1 });
  check("invalid-comparison", invalid.status === "invalid" && invalid.primaryFlag === null && invalid.cities.every((city) => city.status === "unavailable"));

  // All outcomes are private shadow projections. No raw message, state,
  // replay fingerprint, fixture proof, municipal record or real time leaves
  // this runner, and neither comparison success nor gate grants publish rights.
  return {
    schemaVersion: 1, mode: "synthetic-staging-only", fixtureOnly: true, comparisonOnly: true,
    automaticFailoverEnabled: false, passed: true, comparison,
    comparisons: { missing, replayConflict, cityConflict, cityUnavailable, stale, invalid }, checks,
  };
}
