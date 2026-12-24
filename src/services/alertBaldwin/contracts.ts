// Shadow-only evidence contract. This is not a public beach-flag report.
import type { BeachFlagColor } from "../beachFlags/types";

export interface AlertBaldwinObservation {
  schemaVersion: 1;
  source: "AlertBaldwin";
  coverage: "regional";
  primaryFlag: BeachFlagColor | null;
  // Null means the message did not explicitly report purple status.
  purpleFlag: boolean | null;
  issuedAt: string;
  receivedAt: string;
  // SHA-256 of authenticated message content; never a raw email identifier or URL.
  messageDigest: string;
}

export interface AlertBaldwinComparison {
  schemaVersion: 1;
  mode: "shadow";
  source: "AlertBaldwin";
  status: "missing" | "stale" | "invalid" | "conflict" | "agreement" | "unconfirmed";
  coverage: "regional";
  primaryFlag: BeachFlagColor | null;
  purpleFlag: boolean | null;
  issuedAt: string | null;
  receivedAt: string | null;
  comparedAt: string;
  cities: Array<{
    city: "Gulf Shores" | "Orange Beach";
    status: "agreement" | "conflict" | "unavailable" | "unconfirmed";
  }>;
  automaticFailoverEnabled: false;
}
