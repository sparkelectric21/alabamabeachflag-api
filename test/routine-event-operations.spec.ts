import { describe, expect, it } from "vitest";
import { isRoutineEventOperation, prepareRoutineEventChanges } from "../src/services/admin/routineEventOperations";
import type { BeachEvent } from "../src/beachEvents/types";
import type { Env } from "../src/types";

const env = { APP_ENVIRONMENT: "staging", VERIFICATION_ALERT_ENVIRONMENT: "staging", HISTORICAL_DATA_ENVIRONMENT: "staging" } as Env;
const origin = "https://staging.alabamabeachflag.com/admin/service/admin";
const source = "https://official.example/calendar";
const now = new Date("2026-12-15T12:00:00Z");
const event = {
  id: "imported-example-event", beachId: "beach", impactLevel: "informational", status: "pendingReview",
  sourceFacts: { providerId: "official", sourceURL: source }, matchConfidence: "exact",
  location: { classification: "beachSpecific", exactAssignmentSupported: true, proposedBeachId: "beach", conflicts: [] },
  confirmation: { status: "confirmed" }, endAt: "2027-01-27T18:00:00Z", sourceRevision: "v1",
  attentionFlags: ["normalizationWarning"],
} as unknown as BeachEvent;
const verified = { verificationSource: source, verificationNote: "Official calendar date and venue confirmed." };

describe("routine event staging scope", () => {
  it("allows only listed read routes and imported-event PATCH", () => {
    expect(isRoutineEventOperation(new Request(origin + "/beach-events"), env)).toBe(true);
    expect(isRoutineEventOperation(new Request(origin + "/beach-events/imported-e/history"), env)).toBe(true);
    expect(isRoutineEventOperation(new Request(origin + "/beach-events/imported-e", { method: "PATCH" }), env)).toBe(true);
    for (const [path, method] of [
      ["/operational-control", "PATCH"], ["/beach-events/notifications", "PATCH"], ["/beach-events/rules", "POST"],
      ["/beach-events/imported-e", "DELETE"], ["/beach-events", "POST"], ["/beach-events/imported-e%2Fhistory", "PATCH"],
      ["/information-reports", "GET"], ["/app-announcement", "GET"], ["/beach-events/normalize", "POST"],
    ]) expect(isRoutineEventOperation(new Request(origin + path, { method }), env)).toBe(false);
    expect(isRoutineEventOperation(new Request(origin.replace("staging.", "www.") + "/beach-events"), env)).toBe(false);
    expect(isRoutineEventOperation(new Request(origin + "/beach-events"), { ...env, APP_ENVIRONMENT: "production" })).toBe(false);
  });
  it("approves verified routine records and preserves prior notes", () => {
    const out = prepareRoutineEventChanges({ ...event, internalNotes: "Prior note" }, { ...verified, status: "approved" }, now);
    expect(out?.status).toBe("approved");
    expect(out?.internalNotes).toContain("Prior note");
    expect(out?.internalNotes).toContain(source);
  });
  it("publishes only separately approved matching revisions", () => {
    expect(prepareRoutineEventChanges(event, { ...verified, status: "published" }, now)).toBeNull();
    expect(prepareRoutineEventChanges({ ...event, status: "approved", reviewedSourceRevision: "old" }, { ...verified, status: "published" }, now)).toBeNull();
    expect(prepareRoutineEventChanges({ ...event, status: "approved", reviewedSourceRevision: "v1" }, { ...verified, status: "published" }, now)?.status).toBe("published");
  });
  it("blocks risky metadata, unverified source, ambiguous and stale publication", () => {
    for (const changes of [{ ...verified, beachId: "different" }, { ...verified, accessImpact: true }, { ...verified, status: "approved", verificationSource: "https://other.example/" }, { status: "approved" }])
      expect(prepareRoutineEventChanges(event, changes, now)).toBeNull();
    for (const candidate of [{ ...event, impactLevel: "high" }, { ...event, matchConfidence: "ambiguous" }, { ...event, endAt: "2026-12-01T00:00:00Z" }, { ...event, attentionFlags: ["possibleDuplicate"] }])
      expect(prepareRoutineEventChanges(candidate as BeachEvent, { ...verified, status: "approved" }, now)).toBeNull();
  });
  it("allows source-verified disregard of outdated unpublished records only", () => {
    const stale = { ...event, endAt: "2026-12-01T00:00:00Z", matchConfidence: "ambiguous" } as BeachEvent;
    expect(prepareRoutineEventChanges(stale, { ...verified, status: "disregarded" }, now)?.status).toBe("disregarded");
    expect(prepareRoutineEventChanges({ ...stale, status: "published" }, { ...verified, status: "disregarded" }, now)).toBeNull();
  });
});
