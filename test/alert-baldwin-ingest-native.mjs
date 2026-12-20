// Run only the ingest suite with Node 24 native type stripping when the pinned
// repository dev dependencies are unavailable. Uses node:test in place of
// Vitest's compatible test registration; no production dependencies are loaded.
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
registerHooks({
  resolve(specifier,context,nextResolve) {
    if (specifier === "vitest") return nextResolve("node:test",context);
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:") && !/\.[cm]?[jt]sx?$/.test(specifier)) {
      const candidate = new URL(specifier+".ts",context.parentURL);
      if(existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href,context);
    }
    return nextResolve(specifier,context);
  }
});
await import("./alert-baldwin-ingest.spec.ts");
