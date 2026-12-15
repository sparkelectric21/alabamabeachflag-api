import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import type { Env } from "../../types";
import { isRoutineEventOperation } from "./routineEventOperations";
import { runtimeEnvironment } from "../../config/stagingIsolation";

export type AdminAuthMethod = "access" | "legacy-secret";

export interface AdminIdentity {
	method: AdminAuthMethod;
	subject: string;
	role?: "routine-event-operator";
}

export type AccessTokenVerifier = (
	token: string,
	issuer: string,
	audience: string | string[],
) => Promise<JWTPayload>;

const jwksByIssuer = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function csv(value: string | undefined): Set<string> {
	return new Set((value ?? "").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean));
}

function normalizedIssuer(value: string): string {
	return value.replace(/\/+$/, "");
}

async function productionVerifier(token: string, issuer: string, audience: string | string[]): Promise<JWTPayload> {
	let jwks = jwksByIssuer.get(issuer);
	if (!jwks) {
		jwks = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
		jwksByIssuer.set(issuer, jwks);
	}
	const result = await jwtVerify(token, jwks as JWTVerifyGetKey, { issuer, audience });
	return result.payload;
}

function authorized(payload: JWTPayload, env: Env): boolean {
	const identities = csv(env.ACCESS_ALLOWED_IDENTITIES);
	const groups = csv(env.ACCESS_ALLOWED_GROUPS);
	const serviceTokens = csv(env.ACCESS_ALLOWED_SERVICE_TOKENS);

	const commonName = typeof payload.common_name === "string" ? payload.common_name.toLowerCase() : "";
	const subject = typeof payload.sub === "string" ? payload.sub.toLowerCase() : "";
	const isServiceToken = commonName !== "" || payload.sub === "";
	if (isServiceToken) {
		return commonName !== "" && serviceTokens.has(commonName);
	}

	if (identities.size === 0 && groups.size === 0) return false;

	const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
	if (identities.has(email) || identities.has(subject)) return true;

	const tokenGroups = Array.isArray(payload.groups)
		? payload.groups.filter((group): group is string => typeof group === "string").map((group) => group.toLowerCase())
		: [];
	return tokenGroups.some((group) => groups.has(group));
}

function legacyMigrationEnabled(env: Env): boolean {
	return env.ALLOW_LEGACY_REFRESH_SECRET === "true";
}

export async function authenticateAdminRequest(
	request: Request,
	env: Env,
	verifyToken: AccessTokenVerifier = productionVerifier,
): Promise<AdminIdentity | null> {
	const token = request.headers.get("cf-access-jwt-assertion");
	if (token && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) {
		const issuer = normalizedIssuer(env.ACCESS_TEAM_DOMAIN);
		const audiences = [...csv(env.ACCESS_AUD)];
		if (!audiences.length) return null;
		const productionNames = csv(env.ACCESS_PRODUCTION_ROUTINE_EVENT_SERVICE_TOKENS);
		const stagingNames = csv(env.ACCESS_ROUTINE_EVENT_SERVICE_TOKENS);
		const dedicatedAudience = env.ACCESS_PRODUCTION_ROUTINE_EVENT_AUD?.trim().toLowerCase();
		// A separate edge application audience is mandatory. Never treat it as
		// a full-admin audience, even if configured in both lists by mistake.
		const dedicatedValid = Boolean(dedicatedAudience && !audiences.includes(dedicatedAudience));
		const getName = (payload: JWTPayload) => typeof payload.common_name === "string" ? payload.common_name.toLowerCase() : "";
		const getAudiences = (payload: JWTPayload) => Array.isArray(payload.aud) ? payload.aud : typeof payload.aud === "string" ? [payload.aud] : [];
		try {
			const payload = await verifyToken(token, issuer, audiences);
			const name = getName(payload);
			if ((dedicatedValid && dedicatedAudience && getAudiences(payload).includes(dedicatedAudience)) || (name && productionNames.has(name))) return null;
			if (name && stagingNames.has(name)) {
				if (runtimeEnvironment(env) !== "staging" || !isRoutineEventOperation(request, env)) return null;
				return { method: "access", subject: "abf-ai-operations", role: "routine-event-operator" };
			}
			if (authorized(payload, env)) {
				const subject = typeof payload.common_name === "string"
					? "access-service-token"
					: String(payload.email ?? payload.sub ?? "access-identity");
				return { method: "access", subject };
			}
		} catch {
			// A token for the dedicated production application cannot pass the
			// existing admin audience verification. Verify separately below.
		}
		if (dedicatedValid && dedicatedAudience) {
			try {
				const payload = await verifyToken(token, issuer, dedicatedAudience);
				const name = getName(payload);
				const tokenAudiences = getAudiences(payload);
				if (tokenAudiences.length !== 1 || tokenAudiences[0] !== dedicatedAudience || payload.sub !== "" ||
					!name || !productionNames.has(name) || stagingNames.has(name) ||
					runtimeEnvironment(env) !== "production" || !isRoutineEventOperation(request, env)) return null;
				return { method: "access", subject: "abf-ai-operations-production", role: "routine-event-operator" };
			} catch { /* Preserve existing isolated legacy migration behavior. */ }
		}
	}

	if (legacyMigrationEnabled(env)) {
		const supplied = request.headers.get("x-refresh-secret");
		if (supplied && env.REFRESH_SECRET && supplied === env.REFRESH_SECRET) {
			return { method: "legacy-secret", subject: "legacy-refresh-client" };
		}
	}

	return null;
}

export function forbiddenAdminResponse(): Response {
	return Response.json({ error: "Forbidden" }, { status: 403 });
}
