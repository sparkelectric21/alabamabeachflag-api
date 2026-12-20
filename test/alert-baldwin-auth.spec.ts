import { test } from "vitest";
import assert from "node:assert/strict";
import { authorizeAlertBaldwinMessage, sha256Hex } from "../src/services/alertBaldwin/auth";
import type { AlertBaldwinAuthInput, AlertBaldwinAuthPolicy, AlertBaldwinTrustedAttestation, AlertBaldwinTrustedVerifier } from "../src/services/alertBaldwin/auth";

const NOW = new Date("2026-03-15T13:10:00.000Z");
const POLICY = { mode: "synthetic-test-only", expectedRecipient: "flags@abf.test", expectedFrom: "noreply@everbridge.net", expectedSubject: "Today's Beach Flags", expectedOrganizationId: "SYNTHETIC-COUNTY", expectedSignerDomain: "everbridge.net", maxAgeMs: 30 * 60_000 } as const satisfies AlertBaldwinAuthPolicy;
function fixture(extra: Partial<AlertBaldwinAuthInput> = {}): AlertBaldwinAuthInput {
  return { raw: new TextEncoder().encode("Synthetic fixture, never delivered.\r\n"), envelopeFrom: "bounce@vendor.test", envelopeTo: POLICY.expectedRecipient, from: POLICY.expectedFrom, to: POLICY.expectedRecipient, subject: POLICY.expectedSubject, date: "2026-03-15T13:00:00.000Z", rawDate: "Sun, 15 Mar 2026 13:00:00 +0000 (GMT)", messageId: "<synthetic@fixture.test>", bodyText: "Synthetic regional advisory (no real beach condition).", ...extra };
}
async function attest(input: AlertBaldwinAuthInput): Promise<AlertBaldwinTrustedAttestation> {
  return { provenance: "synthetic-trusted-verifier", directReceivingMxVerified: true, dkimVerified: true, dmarcAligned: true, allRequiredHeadersBound: true, fullBodyBound: true, mimeSelectionBound: true, tenantIdentityBound: true, signerDomain: POLICY.expectedSignerDomain, organizationId: POLICY.expectedOrganizationId, rawSha256: await sha256Hex(input.raw), bodySha256: await sha256Hex(input.bodyText), signedFrom: input.from, signedTo: input.to, signedSubject: input.subject, signedDate: input.rawDate, envelopeFrom: input.envelopeFrom, envelopeTo: input.envelopeTo };
}
function verifyWith(extra: Record<string, unknown>): AlertBaldwinTrustedVerifier {
  // Intentionally model an incomplete/invalid dependency response at runtime.
  return async (input) => ({ ...await attest(input), ...extra }) as AlertBaldwinTrustedAttestation;
}
function check(extra: Partial<AlertBaldwinAuthInput> = {}, verifier: AlertBaldwinTrustedVerifier | undefined = attest, policy: AlertBaldwinAuthPolicy | undefined = POLICY, now = NOW) {
  return authorizeAlertBaldwinMessage(fixture(extra), verifier, policy, now);
}

test("missing and disabled policy never invoke the verifier", async () => {
  let called = false;
  const verifier: AlertBaldwinTrustedVerifier = async (input) => { called = true; return attest(input); };
  assert.deepEqual(await authorizeAlertBaldwinMessage(fixture(), verifier, undefined, NOW), { ok: false, reason: "auth_disabled" });
  assert.deepEqual(await check({}, verifier, { mode: "disabled" }), { ok: false, reason: "auth_disabled" });
  assert.equal(called, false);
});

test("no live-recipient policy can activate; reserved suffix cannot be spoofed", async () => {
  for (const expectedRecipient of ["alerts@production.invalid.example.net.evil.com", "flags@evil-example.net", "flags@example.com.attacker.com", "flags@live-company.net"]) {
    assert.deepEqual(await check({ envelopeTo: expectedRecipient, to: expectedRecipient }, attest, { ...POLICY, expectedRecipient }), { ok: false, reason: "auth_policy_invalid" });
  }
});

test("spoofed Authentication-Results, From or vendor claims cannot manufacture verification", async () => {
  const extra = { raw: new TextEncoder().encode("Authentication-Results: mx.cloudflare.net; dkim=pass; dmarc=pass\r\nFrom: AlertBaldwin\r\n\r\nsynthetic") };
  assert.deepEqual(await authorizeAlertBaldwinMessage(fixture(extra), undefined, POLICY, NOW), { ok: false, reason: "auth_unavailable" });
  assert.deepEqual(await check(extra, async () => null), { ok: false, reason: "auth_proof_invalid" });
});

test("synthetic fully bound proof with unsigned Message-ID authorizes exact canonical signed dates", async () => {
  const result = await check();
  assert.ok(result.ok);
  assert.equal(result.issuedAt, "2026-03-15T13:00:00.000Z");
  assert.equal(result.receivedAt, NOW.toISOString());
  assert.match(result.messageDigest, /^[a-f0-9]{64}$/);
  assert.match(result.replayKey, /^[a-f0-9]{64}$/);
  assert.notEqual(result.replayKey, result.messageDigest);
  assert.equal(Object.keys(result).sort().join(","), "issuedAt,messageDigest,ok,receivedAt,replayKey");
});

for (const [name, extra] of Object.entries({ wrongEnvelopeRecipient: { envelopeTo: "other@abf.test" }, wrongSignedRecipient: { to: "other@abf.test" }, wrongFrom: { from: "someone@everbridge.net" }, lookalikeFrom: { from: "noreply@everbridge.net.attacker.test" }, wrongSubject: { subject: "Fwd: Today's Beach Flags" } })) {
  test(`rejects ${name}`, async () => assert.deepEqual(await check(extra), { ok: false, reason: "auth_claim_mismatch" }));
}

for (const [name, extra] of Object.entries({ noMxEvidence: { directReceivingMxVerified: false }, weakDkim: { dkimVerified: false }, unalignedDmarc: { dmarcAligned: false }, unsignedRequiredFields: { allRequiredHeadersBound: false }, partialBody: { fullBodyBound: false }, unsignedMimeInterpretation: { mimeSelectionBound: false }, weakTenant: { tenantIdentityBound: false }, wrongCounty: { organizationId: "SYNTHETIC-OTHER-COUNTY" }, genericVendor: { organizationId: "everbridge.net" }, wrongSigner: { signerDomain: "other.test" }, wrongRawDigest: { rawSha256: "0".repeat(64) }, wrongBodyDigest: { bodySha256: "0".repeat(64) }, wrongBoundFrom: { signedFrom: "other@everbridge.net" }, wrongBoundTo: { signedTo: "other@abf.test" }, wrongBoundSubject: { signedSubject: "other" }, wrongBoundDate: { signedDate: "Sun, 15 Mar 2026 13:00:00 +0000" }, wrongBoundEnvelope: { envelopeTo: "other@abf.test" }, badProvenance: { provenance: "email-header" } })) {
  test(`fails closed on ${name}`, async () => assert.deepEqual(await check({}, verifyWith(extra)), { ok: false, reason: "auth_proof_invalid" }));
}

test("policy cannot treat the shared vendor itself as county identity", async () => {
  for (const expectedOrganizationId of ["everbridge.net", "everbridge", "noreply@everbridge.net"]) {
    assert.deepEqual(await check({}, attest, { ...POLICY, expectedOrganizationId }), { ok: false, reason: "auth_policy_invalid" });
  }
});

for (const rawDate of ["Sun, 15 Mar 2026 13:00:00", "Sun, 15 Mar 2026 13:00:00 -0000", "Sun, 15 Mar 2026 08:00:00 CST", "Sat, 15 Mar 2026 13:00:00 +0000", "Sun, 31 Feb 2026 13:00:00 +0000", "Sun, 15 Mar 2026 13:00:00 +0000 (anything)", "Sun, 15 Mar 2026 08:00:00 -0500 (GMT)", "Sun, 15 Mar 2026 13:00:00 +0099", "Sun, 15 Mar 2026 13:00:00 +1401"]) {
  test(`invalid signed date (${rawDate.replace(/\d/g, "x")}) fails closed`, async () => assert.deepEqual(await check({ rawDate }), { ok: false, reason: "auth_date_invalid" }));
}

test("valid numeric offset equivalent to the signed GMT date remains canonical", async () => {
  const result = await check({ rawDate: "Sun, 15 Mar 2026 08:00:00 -0500" });
  assert.ok(result.ok);
  assert.equal(result.issuedAt, "2026-03-15T13:00:00.000Z");
});

test("MIME parser canonical date must equal independently interpreted signed date", async () => assert.deepEqual(await check({ date: "2026-03-15T13:00:01.000Z" }), { ok: false, reason: "auth_date_invalid" }));

test("future or stale issuance never reaches proof evaluation", async () => {
  let called = false;
  const verifier: AlertBaldwinTrustedVerifier = async (input) => { called = true; return attest(input); };
  assert.deepEqual(await check({ date: "2026-03-15T13:11:00.000Z", rawDate: "Sun, 15 Mar 2026 13:11:00 +0000" }, verifier), { ok: false, reason: "auth_future" });
  assert.deepEqual(await check({ date: "2026-03-15T12:39:00.000Z", rawDate: "Sun, 15 Mar 2026 12:39:00 +0000" }, verifier), { ok: false, reason: "auth_stale" });
  assert.equal(called, false);
});

test("prior Central date is stale even one minute after midnight", async () => {
  const date = "2026-03-15T04:59:00.000Z";
  assert.deepEqual(await check({ date, rawDate: "Sat, 14 Mar 2026 23:59:00 -0500" }, attest, POLICY, new Date("2026-03-15T05:01:00.000Z")), { ok: false, reason: "auth_stale" });
});

test("UTC date turnover alone does not discard same Central date", async () => {
  const result = await check({ date: "2026-03-14T23:59:00.000Z", rawDate: "Sat, 14 Mar 2026 18:59:00 -0500" }, attest, POLICY, new Date("2026-03-15T00:01:00.000Z"));
  assert.ok(result.ok);
});

test("unsigned Message-ID and raw transport-header changes cannot change replay identity", async () => {
  const first = await check();
  const second = await check({ raw: new TextEncoder().encode("Received: synthetic extra transport metadata\r\n"), messageId: undefined });
  const third = await check({ messageId: "<different-unsigned@fixture.test>", envelopeFrom: "different@vendor.test", rawDate: "Sun, 15 Mar 2026 08:00:00 -0500" });
  assert.ok(first.ok && second.ok && third.ok);
  assert.equal(first.replayKey, second.replayKey);
  assert.equal(first.replayKey, third.replayKey);
  assert.equal(first.messageDigest, second.messageDigest);
  assert.equal(first.messageDigest, third.messageDigest);
});

test("same authenticated issuance but changed body hashes to same replay key and different digest (atomic reducer conflict)", async () => {
  const first = await check(), second = await check({ bodyText: "different hypothetical evidence" });
  assert.ok(first.ok && second.ok);
  assert.equal(first.replayKey, second.replayKey);
  assert.notEqual(first.messageDigest, second.messageDigest);
});

test("caller/verifier mutation of raw bytes cannot create a matching authenticated proof", async () => {
  const result = await check({}, async (input) => { input.raw[0] ^= 0xff; return attest(input); });
  assert.deepEqual(result, { ok: false, reason: "auth_proof_invalid" });
});

test("invalid age bound, oversize raw/body and verifier exception fail closed without raw data", async () => {
  assert.deepEqual(await check({}, attest, { ...POLICY, maxAgeMs: 7 * 60 * 60_000 }), { ok: false, reason: "auth_policy_invalid" });
  assert.deepEqual(await check({ raw: new Uint8Array(129 * 1024) }), { ok: false, reason: "auth_input_invalid" });
  assert.deepEqual(await check({ bodyText: "x".repeat(17 * 1024) }), { ok: false, reason: "auth_input_invalid" });
  assert.deepEqual(await check({}, async () => { throw new Error("private fixture sentinel"); }), { ok: false, reason: "auth_unavailable" });
});
