/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from "vitest";
import { safeAppPath } from "./safe-app-path";

// Every 1..4 segment combination of tricky pieces: what safeAppPath lets through must stay in the app as the
// router would read it (no leading "//" or "/\", same origin when resolved again).
describe("probe: segment fuzz", () => {
  it(
    "nothing passed on leaves the origin",
    () => {
      const parts = ["", ".", "..", "%2e", "%2e%2e", ".%2e", "%2E.", "evil.example", "x", "%2f", "%5c", "?", "#", "?//e", "#//e"];
      const origin = window.location.origin;
      let tried = 0;
      let passed = 0;
      const walk = (prefix: string, depth: number) => {
        if (depth === 0) return;
        for (const p of parts) {
          const path = `${prefix}/${p}`;
          tried += 1;
          const out = safeAppPath(path);
          if (out !== null) {
            passed += 1;
            expect(out.startsWith("/") && out[1] !== "/" && out[1] !== "\\", `${path} -> ${out}`).toBe(true);
            expect(new URL(out, origin).origin, `${path} -> ${out}`).toBe(origin);
            // Resolving the output again must not change its meaning to another site either.
            expect(safeAppPath(out), `${path} -> ${out}`).not.toBeNull();
          }
          walk(path, depth - 1);
        }
      };
      walk("", 4);
      console.log("FUZZ", { tried, passed });
    },
    120_000,
  );
});
