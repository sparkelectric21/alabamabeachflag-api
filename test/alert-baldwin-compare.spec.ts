import { describe, test } from "vitest";
import { compareStateCases } from "./alert-baldwin-compare-cases";
describe("AlertBaldwin private shadow comparison and state", () => {
  for (const [name, run] of compareStateCases) test(name, run);
});
