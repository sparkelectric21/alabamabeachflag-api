import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

describe("ABF protected production release", () => {
	it("enforces approval, exact production version and immutable binding/provenance safeguards without network access", () => {
		const result = spawnSync(process.execPath, ["--test", "scripts/abf-production-release.test.mjs"], { encoding: "utf8" });
		expect(result.status, result.stdout + result.stderr).toBe(0);
	});
});
