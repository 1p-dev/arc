import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The boot-matrix harness builds its runtime image from the production
 * `runtime-assets` stage but mirrors the final stage's COPY list by hand, and
 * that list drifted twice on 2026-09-03 (the sandbox-agent helper, then
 * `easy.mjs`): each time the rehearsal failed for a reason the product did not
 * have. This pin keeps the two lists together: every application file the
 * production final stage copies out of `runtime-assets` must be copied by the
 * harness as well.
 */
const repo = join(__dirname, "..", "..");

function copiedFromRuntimeAssets(dockerfile: string): string[] {
  const text = readFileSync(join(repo, dockerfile), "utf8");
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^COPY --from=runtime-assets\s+(?:--chown=\S+\s+)?(\/app\/[^\s]+)\s+/);
    if (m) out.push(m[1]);
  }
  return out;
}

describe("boot-matrix harness image parity", () => {
  it("copies every /app file the production final stage copies from runtime-assets", () => {
    const production = copiedFromRuntimeAssets("Dockerfile");
    const harness = copiedFromRuntimeAssets("scripts/boot-matrix/Dockerfile");
    expect(production.length).toBeGreaterThan(3);
    const missing = production.filter((p) => !harness.includes(p));
    expect(missing, `harness Dockerfile misses: ${missing.join(", ")}`).toEqual([]);
  });

  it("copies both CLI entry files", () => {
    const harness = copiedFromRuntimeAssets("scripts/boot-matrix/Dockerfile");
    expect(harness).toContain("/app/easy.mjs");
    expect(harness).toContain("/app/openclaw.mjs");
  });
});
