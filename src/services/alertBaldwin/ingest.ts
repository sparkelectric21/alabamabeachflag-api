// No live Worker handler, mail routing, I/O, storage, reply or acknowledgement.
// A candidate is shadow-only and still requires the independent atomic reducer.
import type { AlertBaldwinObservation } from "./contracts";
import {
  authorizeAlertBaldwinMessage,
  type AlertBaldwinAuthFailureReason,
  type AlertBaldwinAuthPolicy,
  type AlertBaldwinTrustedVerifier,
} from "./auth";
import { parseAlertBaldwinHtml, parseAlertBaldwinPlainText, type ParsedAlertBaldwinBody } from "./parser";

export const MAX_ALERT_BALDWIN_RAW_BYTES = 128 * 1024;
const MAX_NORMALIZED_BODY_BYTES = 16 * 1024;
const MAX_HEADERS = 128;
const MAX_HEADER_CHARS = 8192;
const MAX_RAW_CHUNKS = 4096;
const MAX_RAW_READ_MS = 5_000;

const EXPECTED_DISPLAY_NAME = "AlertBaldwin";
const EXPECTED_FROM = "noreply@everbridge.net";
const EXPECTED_SUBJECT = "Today's Beach Flags";

/** Narrow dependency contract for a real MIME parser adapter (e.g. future,
 * separately approved pinned PostalMime); the current code has no parser
 * dependency installed. Never construct it from magic strings or mail headers.
 *
 * It must preserve duplicate headers in order and surface attachments/nested
 * messages, not fetch resources, and parse with bounded security settings.
 */
export interface ParsedAlertBaldwinMime {
  from?: { name?: string; address?: string };
  to?: readonly { address?: string }[];
  subject?: string;
  date?: string;
  messageId?: string;
  text?: string;
  html?: string;
  headers: readonly { key: string; value: string }[];
  attachments: readonly unknown[];
}

export interface AlertBaldwinRawMail {
  raw: ReadableStream<Uint8Array>;
  rawSize: number;
  envelopeFrom: string;
  envelopeTo: string;
}

export interface AlertBaldwinIngestDependencies {
  parseMime?: (raw: Uint8Array) => Promise<ParsedAlertBaldwinMime>;
  verifyAuth?: AlertBaldwinTrustedVerifier;
  policy?: AlertBaldwinAuthPolicy;
}

type IngestFailureReason =
  | "raw_size_invalid" | "raw_stream_invalid" | "mime_parser_unavailable"
  | "mime_invalid" | "template_unrecognized" | "body_conflict"
  | "authentication_failed";

export type AlertBaldwinIngestResult = {
  ok: true;
  observation: AlertBaldwinObservation;
  /** Internal atomic replay key; never include it in a public report. */
  replayKey: string;
} | {
  ok: false;
  reason: IngestFailureReason;
  authReason?: AlertBaldwinAuthFailureReason;
};

async function readBoundedRaw(raw: ReadableStream<Uint8Array>, declaredSize: number): Promise<Uint8Array | null> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let success = false;
  try {
    reader = raw.getReader();
    const result = new Uint8Array(declaredSize);
    let offset = 0, chunks = 0;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error("raw_read_timeout")), MAX_RAW_READ_MS);
    });
    while (true) {
      const next = await Promise.race([reader.read(), timeout]);
      if (next.done) break;
      if (++chunks > MAX_RAW_CHUNKS || !(next.value instanceof Uint8Array) || next.value.length === 0 || offset + next.value.length > declaredSize) return null;
      result.set(next.value, offset);
      offset += next.value.length;
    }
    if (offset !== declaredSize) return null;
    success = true;
    return result;
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (reader) {
      // Don't await an untrusted stream's cancellation callback.
      if (!success) void reader.cancel().catch(() => undefined);
      try { reader.releaseLock(); } catch { /* a timed out read may still unwind */ }
    }
  }
}

function requiredHeaders(mime: ParsedAlertBaldwinMime): { rawDate: string } | null {
  if (!Array.isArray(mime.headers) || mime.headers.length === 0 || mime.headers.length > MAX_HEADERS) return null;
  const fields = new Map<string, string[]>();
  for (const header of mime.headers) {
    if (!header || typeof header.key !== "string" || !/^[A-Za-z0-9-]{1,128}$/.test(header.key) ||
      typeof header.value !== "string" || header.value.length > MAX_HEADER_CHARS || /[\u0000]/.test(header.value)) return null;
    const name = header.key.toLowerCase();
    const values = fields.get(name) ?? [];
    values.push(header.value);
    fields.set(name, values);
  }
  for (const field of ["from", "to", "subject", "date"]) {
    if (fields.get(field)?.length !== 1) return null;
  }
  // Reject ambiguous MIME structure before using normalized body representations.
  for (const field of ["content-type", "content-transfer-encoding", "mime-version", "sender", "resent-from", "resent-to", "resent-date"]) {
    if ((fields.get(field)?.length ?? 0) > 1) return null;
  }
  // A re-sent message is not an original observation even when template text matches.
  if (["resent-from", "resent-to", "resent-date"].some((field) => fields.has(field))) return null;
  const rawDate = fields.get("date")?.[0];
  return typeof rawDate === "string" ? { rawDate } : null;
}

const encoder = new TextEncoder();
function chooseBody(mime: ParsedAlertBaldwinMime): { ok: true; body: ParsedAlertBaldwinBody } | { ok: false; reason: "template_unrecognized" | "body_conflict" } {
  // Unknown/invalid media kinds are not a fallback. If both MIME alternatives
  // exist, require independently parsed agreement on the exact supported alert.
  if ((mime.text !== undefined && typeof mime.text !== "string") || (mime.html !== undefined && typeof mime.html !== "string")) return { ok: false, reason: "template_unrecognized" };
  const textPresent = typeof mime.text === "string";
  const htmlPresent = typeof mime.html === "string";
  const text = textPresent ? parseAlertBaldwinPlainText(mime.text!) : null;
  const html = htmlPresent ? parseAlertBaldwinHtml(mime.html!) : null;
  if (textPresent && htmlPresent && (!text || !html || text.primaryFlag !== html.primaryFlag || text.purpleFlag !== html.purpleFlag)) return { ok: false, reason: "body_conflict" };
  const body = text ?? html;
  if (!body || encoder.encode(body.bodyText).byteLength > MAX_NORMALIZED_BODY_BYTES) return { ok: false, reason: "template_unrecognized" };
  return { ok: true, body };
}

export async function ingestAlertBaldwinRawMail(
  input: AlertBaldwinRawMail,
  deps: AlertBaldwinIngestDependencies,
  now: Date,
): Promise<AlertBaldwinIngestResult> {
  // Explicit disabled default. In particular, no trusted verifier, no parsing.
  if (deps?.policy?.mode !== "synthetic-test-only") return { ok: false, reason: "authentication_failed", authReason: "auth_disabled" };
  if (typeof deps.verifyAuth !== "function") return { ok: false, reason: "authentication_failed", authReason: "auth_unavailable" };
  if (typeof deps.parseMime !== "function") return { ok: false, reason: "mime_parser_unavailable" };
  if (!input || !Number.isSafeInteger(input.rawSize) || input.rawSize <= 0 || input.rawSize > MAX_ALERT_BALDWIN_RAW_BYTES) return { ok: false, reason: "raw_size_invalid" };
  if (!(input.raw instanceof ReadableStream) || !(now instanceof Date) || !Number.isFinite(now.valueOf())) return { ok: false, reason: "raw_stream_invalid" };
  // Snapshot policy/receipt/envelope before async work. Parse a copy; the trusted
  // verifier receives the untouched bounded MIME bytes.
  const policy = { ...deps.policy };
  const verifyAuth = deps.verifyAuth, parseMime = deps.parseMime;
  const receivedAt = new Date(now.valueOf());
  const envelopeFrom = input.envelopeFrom, envelopeTo = input.envelopeTo;
  const raw = await readBoundedRaw(input.raw, input.rawSize);
  if (!raw) return { ok: false, reason: "raw_stream_invalid" };
  try {
    const mime = await parseMime(raw.slice());
    if (!mime || typeof mime !== "object" || mime.from?.name !== EXPECTED_DISPLAY_NAME || mime.from.address !== EXPECTED_FROM || mime.subject !== EXPECTED_SUBJECT ||
      !Array.isArray(mime.to) || mime.to.length !== 1 || typeof mime.to[0]?.address !== "string" || mime.to[0].address !== envelopeTo || typeof mime.date !== "string" ||
      !Array.isArray(mime.attachments) || mime.attachments.length !== 0) return { ok: false, reason: "mime_invalid" };
    const headers = requiredHeaders(mime);
    if (!headers) return { ok: false, reason: "mime_invalid" };
    const selected = chooseBody(mime);
    if (!selected.ok) return selected;
    const auth = await authorizeAlertBaldwinMessage({
      raw, envelopeFrom, envelopeTo, from: mime.from.address, to: mime.to[0].address,
      subject: mime.subject, date: mime.date, rawDate: headers.rawDate,
      // Message-ID is not signed in the observed template and is not an
      // authorization or replay identity. The verifier owns replay derivation.
      bodyText: selected.body.bodyText,
    }, verifyAuth, policy, receivedAt);
    if (!auth.ok) return { ok: false, reason: "authentication_failed", authReason: auth.reason };
    return {
      ok: true,
      replayKey: auth.replayKey,
      observation: {
        schemaVersion: 1,
        source: "AlertBaldwin",
        coverage: "regional",
        primaryFlag: selected.body.primaryFlag,
        purpleFlag: null,
        issuedAt: auth.issuedAt,
        receivedAt: auth.receivedAt,
        messageDigest: auth.messageDigest,
      },
    };
  } catch {
    // Never expose parser exceptions, raw content, header values, sender
    // identifiers, tracking links, signatures or attachments.
    return { ok: false, reason: "mime_invalid" };
  }
}
