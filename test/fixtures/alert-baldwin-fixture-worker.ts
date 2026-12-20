/**
 * LOCAL TEST ENTRYPOINT ONLY. Not selected by any Wrangler configuration and
 * never part of either deployed Worker. Miniflare dispatches fixed local
 * requests with an ephemeral test token; this is NOT Cloudflare Access auth.
 */
import {
  alertBaldwinFixtureEnvironmentAllowed,
  runAlertBaldwinStagingFixture,
  type AlertBaldwinFixtureEnvironment,
} from "../../src/local/alertBaldwinStagingFixtureRunner";

export type AlertBaldwinFixtureWorkerEnvironment = AlertBaldwinFixtureEnvironment & {
  ALERT_BALDWIN_FIXTURE_TEST_TOKEN?: string;
};

const FIXTURE_URL = "http://127.0.0.1/__fixture/alertbaldwin";
const TOKEN = /^[0-9a-f]{64}$/;
const BEARER = /^Bearer ([0-9a-f]{64})$/;
const encoder = new TextEncoder();

function response(data: unknown, status: number, allow?: "POST"): Response {
  const headers = {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    ...(allow ? { Allow: allow } : {}),
  };
  return Response.json(data, { status, headers });
}
function failure(status: number, error: string, allow?: "POST"): Response {
  return response({ error }, status, allow);
}

async function tokenMatches(expected: string | undefined, authorization: string | null): Promise<boolean> {
  if (typeof expected !== "string" || !TOKEN.test(expected)) return false;
  const supplied = authorization && BEARER.exec(authorization)?.[1];
  if (!supplied) return false;
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
    crypto.subtle.digest("SHA-256", encoder.encode(supplied)),
  ]);
  const a = new Uint8Array(left), b = new Uint8Array(right);
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a[i] ^ b[i];
  return mismatch === 0;
}

async function bodyIsEmpty(request: Request): Promise<boolean> {
  // workerd can represent a bodyless HTTP POST as a zero-length stream.
  // Refuse declared content or transfer encoding; then verify EOF without
  // buffering. Do not trust a user-supplied Content-Length alone.
  const length = request.headers.get("content-length");
  if (request.headers.has("content-type") || request.headers.has("transfer-encoding")
    || (length !== null && length !== "0")) return false;
  if (request.body === null) return true;
  if (length !== "0") return false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;
  try {
    reader = request.body.getReader();
    const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 1000); });
    ended = await Promise.race([reader.read().then((result) => result.done === true), timeout]);
    return ended;
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (reader) {
      if (!ended) void reader.cancel().catch(() => undefined);
      try { reader.releaseLock(); } catch { /* pending read may unwind */ }
    }
  }
}

export async function handleAlertBaldwinFixtureRequest(
  request: Request,
  env: AlertBaldwinFixtureWorkerEnvironment,
): Promise<Response> {
  try {
    // Deliberately require an exact loopback test URL. No production handler,
    // fallback route, redirect, CORS, or provider/credential lookup is present.
    if (request.url !== FIXTURE_URL || !alertBaldwinFixtureEnvironmentAllowed(env)) {
      return failure(404, "not_found");
    }
    if (!await tokenMatches(env.ALERT_BALDWIN_FIXTURE_TEST_TOKEN, request.headers.get("authorization"))) {
      return failure(403, "forbidden");
    }
    if (request.method !== "POST") return failure(405, "method_not_allowed", "POST");
    // No user input is accepted by the fixture. Never parse or buffer mail.
    if (!await bodyIsEmpty(request)) return failure(400, "body_not_allowed");
    return response(await runAlertBaldwinStagingFixture(env), 200);
  } catch {
    // Do not expose implementation errors, secrets, or raw fixture bytes.
    return failure(500, "fixture_failed");
  }
}

// Only local test harnesses may import this default handler. No scheduled,
// queue, email, alarm or RPC entrypoint exists.
export default { fetch: handleAlertBaldwinFixtureRequest };
