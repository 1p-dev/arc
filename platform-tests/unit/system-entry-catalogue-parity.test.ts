/**
 * The system-entry catalogue.
 *
 * `runtime/src/sessions/system-entry.ts` owns `SYSTEM_ENTRY_TYPE_VALUES`, the
 * catalogue the runtime validates against. This file used to hold the parity
 * guard between it and the plugin's hand-mirrored union in
 * plugin/src/types/player-one-plugin-sdk.d.ts. The mirror retired with the
 * plugin: one catalogue, compiled from runtime source everywhere, so the
 * silent-drift direction the guard watched for (a type present in the mirror
 * but absent from the catalogue) cannot exist any more.
 *
 * What survives is the half that was never about the mirror: the catalogue's
 * own hygiene. `as const` does not stop a duplicated literal, and the named
 * pin keeps `job-cancelled-stop` (2026-08-16) from quietly shrinking away.
 */

import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const GATEWAY_CATALOGUE = path.join(repoRoot, "runtime/src/sessions/system-entry.ts");

/** The string literals in `export const SYSTEM_ENTRY_TYPE_VALUES = [ ... ]`. */
function readGatewayTypes(): string[] {
  const source = fs.readFileSync(GATEWAY_CATALOGUE, "utf8");
  const start = source.indexOf("SYSTEM_ENTRY_TYPE_VALUES = [");
  expect(start, "SYSTEM_ENTRY_TYPE_VALUES not found in the gateway catalogue").toBeGreaterThan(-1);
  const end = source.indexOf("] as const", start);
  expect(end, "unterminated SYSTEM_ENTRY_TYPE_VALUES array").toBeGreaterThan(start);
  return [...source.slice(start, end).matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]);
}

describe("system-entry catalogue", () => {
  it("carries the cancelled-job coordinator stop", () => {
    expect(readGatewayTypes()).toContain("job-cancelled-stop");
  });

  it("keeps the list free of duplicates", () => {
    const values = readGatewayTypes();
    expect(values.length).toBeGreaterThan(0);
    expect(new Set(values).size).toBe(values.length);
  });
});
