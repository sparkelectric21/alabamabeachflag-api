import type { BeachEvent } from "../../beachEvents/types";
import type { Env } from "../../types";
import { runtimeEnvironment } from "../../config/stagingIsolation";

// Only exact same-origin admin API routes. Production is separately gated and disabled by default.
export function isRoutineEventOperation(request: Request, env: Env): boolean {
	const environment = runtimeEnvironment(env);
	const url = new URL(request.url);
	if (environment === "staging") {
		if (url.origin !== "https://staging.alabamabeachflag.com") return false;
	} else if (environment === "production") {
		if (env.APP_ENVIRONMENT !== "production" || env.ABF_PRODUCTION_ROUTINE_EVENT_READ_ENABLED !== "true" || url.origin !== "https://www.alabamabeachflag.com") return false;
		if (request.method !== "GET" && env.ABF_PRODUCTION_ROUTINE_EVENT_WRITE_ENABLED !== "true") return false;
	} else return false;
	const root = environment === "production" ? "/admin/service/operations/admin" : "/admin/service/admin";
	if (request.method === "GET" && [
		root + "/beach-events", root + "/provider-health", root + "/verification",
		root + "/historical-data", root + "/environment-diagnostics",
	].includes(url.pathname)) return true;
	const prefix = root + "/beach-events/";
	if (!url.pathname.startsWith(prefix)) return false;
	const suffix = url.pathname.slice(prefix.length);
	const history = suffix.endsWith("/history");
	if (history && request.method !== "GET") return false;
	if (!history && request.method !== "PATCH") return false;
	const segment = history ? suffix.slice(0, -"/history".length) : suffix;
	if (!segment || segment.includes("/")) return false;
	try {
		const id = decodeURIComponent(segment);
		return id.startsWith("imported-") && !id.includes("/") && !id.includes("\\") && !id.includes("\u0000");
	} catch { return false; }
}

const fields = new Set(["status", "title", "summary", "fullDescription", "verificationSource", "verificationNote"]);
const statuses = new Set(["approved", "published", "disregarded"]);
const reviewStates = new Set(["discovered", "pendingReview", "approved"]);

/** Validate a narrow set of routine mutations, then translate evidence to the existing audit notes field. */
export function prepareRoutineEventChanges(current: BeachEvent, input: Record<string, unknown>, now: Date): Record<string, unknown> | null {
	if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k => !fields.has(k))) return null;
	if (current.impactLevel !== "informational" || current.sourceFacts.providerId === "manual" || current.accessImpact || current.parkingImpact || current.trafficImpact) return null;
	const source = input.verificationSource, note = input.verificationNote;
	if (typeof source !== "string" || source.length > 2048 || typeof note !== "string" || !note.trim() || note.length > 500 || /[\r\n]/.test(note)) return null;
	const officialSources = [current.sourceFacts.sourceURL, current.sourceFacts.officialURL, current.sourceFacts.registrationURL, current.sourceCalendarURL].filter(Boolean);
	try { if (new URL(source).protocol !== "https:" || !officialSources.includes(source)) return null; } catch { return null; }
	const status = input.status;
	if (status !== undefined && (typeof status !== "string" || !statuses.has(status))) return null;
	const metadataKeys = ["title", "summary", "fullDescription"].filter(k => k in input);
	if (metadataKeys.some(k => typeof input[k] !== "string" || !(input[k] as string).trim())) return null;
	if (status === undefined && metadataKeys.length === 0) return null;
	if (status === "disregarded") {
		if (!reviewStates.has(current.status) || metadataKeys.length) return null;
	} else {
		// Do not turn an ambiguous or materially changed candidate into an exact public event.
		if (current.location?.classification !== "beachSpecific" || !current.location.exactAssignmentSupported ||
			current.location.proposedBeachId !== current.beachId || current.location.conflicts.length || current.locationReviewRequired ||
			current.matchConfidence !== "exact" || current.possibleDuplicateOf || current.duplicateAssessment ||
			(current.attentionFlags ?? []).some(flag => flag !== "normalizationWarning") ||
			current.sourceFacts.sourceStatus === "cancelled" || current.sourceFacts.sourceStatus === "postponed" || current.sourceFacts.sourceStatus === "tentative" ||
			current.confirmation?.status !== "confirmed" || !Number.isFinite(Date.parse(current.endAt)) || Date.parse(current.endAt) <= now.getTime()) return null;
		if (status === "published") {
			if (current.status !== "approved" || current.reviewedSourceRevision !== current.sourceRevision || metadataKeys.length) return null;
		} else if (!reviewStates.has(current.status)) return null;
	}
	const changes = Object.fromEntries(Object.entries(input).filter(([k]) => k !== "verificationSource" && k !== "verificationNote"));
	changes.internalNotes = [current.internalNotes, "[ABF AI Operations " + now.toISOString() + "] Official source: " + source + " | " + note.trim()].filter(Boolean).join("\n");
	return changes;
}
