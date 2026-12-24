/**
 * Local, fixture-only authentication boundary for AlertBaldwin evidence.
 * NO production verifier or live policy exists. Do not build trust from email headers.
 * See evidence/security.md for the required independent verification before activation.
 */
export interface AlertBaldwinAuthInput {
  raw: Uint8Array;
  envelopeFrom: string;
  envelopeTo: string;
  from: string;
  to: string;
  subject: string;
  /** Canonical UTC ISO parsed from the single signed Date field. */
  date: string;
  /** Original, unfolded single Date header, including an explicit numeric timezone. */
  rawDate: string;
  /** Untrusted transport identifier, optional and intentionally ignored for auth/replay. */
  messageId?: string;
  /** The exact selected/normalized body text consumed by the business parser. */
  bodyText: string;
}

export type AlertBaldwinAuthPolicy = { mode: "disabled" } | {
  mode: "synthetic-test-only";
  expectedRecipient: string;
  expectedFrom: string;
  expectedSubject: string;
  expectedOrganizationId: string;
  expectedSignerDomain: string;
  maxAgeMs: number;
};

/** Internal test-only attestation, supplied exclusively by an injected trusted verifier.
 * Booleans represent verified assertions, not parsed claims. No header or raw body
 * string is permitted to produce this type on its own.
 */
export interface AlertBaldwinTrustedAttestation {
  provenance: "synthetic-trusted-verifier";
  directReceivingMxVerified: true;
  dkimVerified: true;
  dmarcAligned: true;
  allRequiredHeadersBound: true;
  fullBodyBound: true;
  mimeSelectionBound: true;
  tenantIdentityBound: true;
  signerDomain: string;
  organizationId: string;
  rawSha256: string;
  bodySha256: string;
  signedFrom: string;
  signedTo: string;
  signedSubject: string;
  signedDate: string;
  /** Optional compatibility field, intentionally ignored: vendor Message-ID is unsigned. */
  signedMessageId?: string;
  envelopeFrom: string;
  envelopeTo: string;
}

export type AlertBaldwinTrustedVerifier = (input: Readonly<AlertBaldwinAuthInput>) => Promise<AlertBaldwinTrustedAttestation | null>;

export type AlertBaldwinAuthFailureReason =
  | "auth_disabled"
  | "auth_policy_invalid"
  | "auth_input_invalid"
  | "auth_claim_mismatch"
  | "auth_date_invalid"
  | "auth_future"
  | "auth_stale"
  | "auth_unavailable"
  | "auth_proof_invalid";

export type AlertBaldwinAuthResult = {
  ok: true;
  issuedAt: string;
  receivedAt: string;
  messageDigest: string;
  /** Internal atomic authenticated issuance key, not a Message-ID or public field. */
  replayKey: string;
} | { ok: false; reason: AlertBaldwinAuthFailureReason };

const MAX_RAW_BYTES = 128 * 1024;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_AGE_MS = 6 * 60 * 60 * 1000;
const encoder = new TextEncoder();
const lowerHex64 = /^[a-f0-9]{64}$/;
const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Independent digest of the raw bytes or exact selected UTF-8 text. */
export async function sha256Hex(bytes: Uint8Array | string): Promise<string> {
  const source = typeof bytes === "string" ? encoder.encode(bytes) : bytes;
  // Explicit, owned ArrayBuffer prevents SharedArrayBuffer typing ambiguity.
  const copied = new ArrayBuffer(source.byteLength);
  new Uint8Array(copied).set(source);
  const digest = await crypto.subtle.digest("SHA-256", copied);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function fail(reason: AlertBaldwinAuthFailureReason): AlertBaldwinAuthResult {
  return { ok: false, reason };
}

function singleLine(value: unknown, maxLength = 256): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength && value === value.trim() && !/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/.test(value);
}

function isDomain(value: unknown): value is string {
  return singleLine(value, 253) && value.split(".").length > 1 && value.split(".").every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label));
}

function isAddress(value: unknown): value is string {
  if (!singleLine(value, 254)) return false;
  const at = value.lastIndexOf("@");
  if (at < 1 || at !== value.indexOf("@")) return false;
  const local = value.slice(0, at), domain = value.slice(at + 1);
  return local.length <= 64 && /^[A-Za-z0-9!#$%&'*+\/=?^_`{|}~.-]+$/.test(local) && !local.startsWith(".") && !local.endsWith(".") && !local.includes("..") && isDomain(domain);
}

/** Only reserved test recipient domains are accepted. There is no live mode. */
function reservedFixtureRecipient(address: string): boolean {
  const domain = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
  return /\.(?:test|example|invalid)$/.test(domain) || /(?:^|\.)example\.(?:com|net|org)$/.test(domain);
}

function strictSignedDate(value: unknown): string | null {
  if (!singleLine(value, 96)) return null;
  // A numeric offset is mandatory. RFC 5322 -0000 means offset unknown, not UTC.
  // Reject local timezone abbreviations, omitted timezones and parser normalization.
  const fields = /^(?:(Sun|Mon|Tue|Wed|Thu|Fri|Sat), )?(\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})( \(GMT\))?$/i.exec(value);
  if (!fields) return null;
  const day = Number(fields[2]), month = months.indexOf(fields[3].toLowerCase()), year = Number(fields[4]);
  const hour = Number(fields[5]), minute = Number(fields[6]), second = Number(fields[7]);
  const offsetHour = Number(fields[9]), offsetMinute = Number(fields[10]);
  if (fields[11] && !(fields[8] === "+" && offsetHour === 0 && offsetMinute === 0)) return null;
  if (year < 1000 || hour > 23 || minute > 59 || second > 59 || offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0) || (fields[8] === "-" && offsetHour === 0 && offsetMinute === 0)) return null;
  const wallTime = new Date(Date.UTC(year, month, day, hour, minute, second));
  if (wallTime.getUTCFullYear() !== year || wallTime.getUTCMonth() !== month || wallTime.getUTCDate() !== day || (fields[1] && weekdays[wallTime.getUTCDay()] !== fields[1].toLowerCase())) return null;
  const offset = (fields[8] === "+" ? 1 : -1) * (offsetHour * 60 + offsetMinute);
  return new Date(wallTime.valueOf() - offset * 60_000).toISOString();
}

function centralDay(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const field = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${field("year")}-${field("month")}-${field("day")}`;
}

function safePolicy(policy: Extract<AlertBaldwinAuthPolicy, { mode: "synthetic-test-only" }>): boolean {
  if (!isAddress(policy.expectedRecipient) || !reservedFixtureRecipient(policy.expectedRecipient) || !isAddress(policy.expectedFrom) || !singleLine(policy.expectedSubject) || !singleLine(policy.expectedOrganizationId, 128) || !isDomain(policy.expectedSignerDomain) || !Number.isInteger(policy.maxAgeMs) || policy.maxAgeMs < 1 || policy.maxAgeMs > MAX_AGE_MS) return false;
  // Explicitly prevent a bare shared vendor domain/name/address from being used
  // as the tenant identity. The trusted verifier must independently bind the
  // precise organization, not merely repeat a string from the message.
  const tenant = policy.expectedOrganizationId.toLowerCase();
  const vendor = policy.expectedSignerDomain.toLowerCase();
  return tenant !== vendor && tenant !== vendor.split(".")[0] && tenant !== policy.expectedFrom.toLowerCase();
}

/** Authorize synthetic evidence exclusively; callers must enforce atomic replay
 * protection using replayKey and messageDigest at commit time. Untrusted fields
 * from message.headers are never credentials or provider verification.
 */
export async function authorizeAlertBaldwinMessage(
  input: AlertBaldwinAuthInput,
  verifier: AlertBaldwinTrustedVerifier | undefined,
  policy: AlertBaldwinAuthPolicy | undefined,
  now: Date,
): Promise<AlertBaldwinAuthResult> {
  if (policy?.mode !== "synthetic-test-only") return fail("auth_disabled");
  const fixedPolicy = { ...policy };
  if (!safePolicy(fixedPolicy)) return fail("auth_policy_invalid");
  if (!input || !(input.raw instanceof Uint8Array) || input.raw.byteLength === 0 || input.raw.byteLength > MAX_RAW_BYTES || !isAddress(input.envelopeFrom) || !isAddress(input.envelopeTo) || !isAddress(input.from) || !isAddress(input.to) || !singleLine(input.subject) || typeof input.bodyText !== "string" || input.bodyText.length === 0 || input.bodyText.length > MAX_BODY_BYTES || /[\u0000]/.test(input.bodyText) || encoder.encode(input.bodyText).byteLength > MAX_BODY_BYTES || !(now instanceof Date) || !Number.isFinite(now.valueOf())) return fail("auth_input_invalid");
  // Copy before async work to avoid caller/verifier mutation of authenticated claims.
  const claims: AlertBaldwinAuthInput = { ...input, raw: new Uint8Array(input.raw) };
  const received = new Date(now.valueOf());
  if (claims.envelopeTo !== fixedPolicy.expectedRecipient || claims.to !== fixedPolicy.expectedRecipient || claims.from !== fixedPolicy.expectedFrom || claims.subject !== fixedPolicy.expectedSubject) return fail("auth_claim_mismatch");
  const issuedAt = strictSignedDate(claims.rawDate);
  if (!issuedAt || claims.date !== issuedAt) return fail("auth_date_invalid");
  const issued = new Date(issuedAt);
  const age = received.valueOf() - issued.valueOf();
  if (age < 0) return fail("auth_future");
  if (age > fixedPolicy.maxAgeMs || centralDay(issued) !== centralDay(received)) return fail("auth_stale");
  if (typeof verifier !== "function") return fail("auth_unavailable");
  try {
    const rawSha = await sha256Hex(claims.raw), bodySha = await sha256Hex(claims.bodyText);
    const proof = await verifier(Object.freeze({ ...claims, raw: new Uint8Array(claims.raw) }));
    if (!proof || proof.provenance !== "synthetic-trusted-verifier" || proof.directReceivingMxVerified !== true || proof.dkimVerified !== true || proof.dmarcAligned !== true || proof.allRequiredHeadersBound !== true || proof.fullBodyBound !== true || proof.mimeSelectionBound !== true || proof.tenantIdentityBound !== true || proof.signerDomain !== fixedPolicy.expectedSignerDomain || proof.organizationId !== fixedPolicy.expectedOrganizationId || !lowerHex64.test(proof.rawSha256) || !lowerHex64.test(proof.bodySha256) || proof.rawSha256 !== rawSha || proof.bodySha256 !== bodySha || proof.signedFrom !== claims.from || proof.signedTo !== claims.to || proof.signedSubject !== claims.subject || proof.signedDate !== claims.rawDate || proof.envelopeFrom !== claims.envelopeFrom || proof.envelopeTo !== claims.envelopeTo) return fail("auth_proof_invalid");
    // Omit raw transport details from identity: replay cannot yield a new digest
    // merely by injecting Received fields, editing unsigned Message-ID, or changing
    // the SMTP envelope sender. Same authenticated issuance with a different body
    // shares replayKey but differs in digest: retain a conflict, never overwrite it.
    const issuance = [fixedPolicy.expectedOrganizationId, claims.from, claims.to, claims.subject, issuedAt];
    const replayKey = await sha256Hex(JSON.stringify(["alert-baldwin-replay-v1", ...issuance]));
    const messageDigest = await sha256Hex(JSON.stringify(["alert-baldwin-message-v1", ...issuance, bodySha]));
    return { ok: true, issuedAt, receivedAt: received.toISOString(), messageDigest, replayKey };
  } catch {
    // Never surface verifier exceptions, raw headers, signatures or body text.
    return fail("auth_unavailable");
  }
}
