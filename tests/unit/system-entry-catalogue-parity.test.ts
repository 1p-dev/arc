/**
 * The system-entry catalogue is written down twice, and nothing kept the copies
 * honest until this test.
 *
 * `easyclaw/src/sessions/system-entry.ts` owns `SYSTEM_ENTRY_TYPE_VALUES`, the
 * real catalogue the gateway validates against. The plugin cannot import it
 * (it consumes the gateway through `openclaw/plugin-sdk/*`), so it hand-mirrors
 * the union in `plugin/src/types/openclaw-plugin-sdk.d.ts`.
 *
 * One direction of drift is already caught by the compiler: a plugin that emits
 * a type missing from its own mirror does not build. The dangerous direction is
 * the opposite one, and it is silent -- a type present in the plugin mirror but
 * absent from the gateway catalogue compiles perfectly and then fails at
 * runtime, when the gateway rejects the delivery. That is a broken job callback
 * discovered in production rather than in CI.
 *
 * Adding `job-cancelled-stop` (2026-08-16) needed edits in both files, which is
 * exactly the moment to notice the pairing is unguarded.
 *
 * Deliberately compares the FILES as text rather than importing either side:
 * one is a `.d.ts` with no runtime representation at all, so parsing is the
 * only way to see what the plugin actually declares.
 */

import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const GATEWAY_CATALOGUE = path.join(repoRoot, "easyclaw/src/sessions/system-entry.ts");
const PLUGIN_MIRROR = path.join(repoRoot, "plugin/src/types/openclaw-plugin-sdk.d.ts");

/** The string literals in `export const SYSTEM_ENTRY_TYPE_VALUES = [ ... ]`. */
function readGatewayTypes(): string[] {
  const source = fs.readFileSync(GATEWAY_CATALOGUE, "utf8");
  const start = source.indexOf("SYSTEM_ENTRY_TYPE_VALUES = [");
  expect(start, "SYSTEM_ENTRY_TYPE_VALUES not found in the gateway catalogue").toBeGreaterThan(-1);
  const end = source.indexOf("] as const", start);
  expect(end, "unterminated SYSTEM_ENTRY_TYPE_VALUES array").toBeGreaterThan(start);
  return [...source.slice(start, end).matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]);
}

/** The string literals in the mirrored `export type SystemEntryType = | "..."`. */
function readPluginMirror(): string[] {
  const source = fs.readFileSync(PLUGIN_MIRROR, "utf8");
  const start = source.indexOf("export type SystemEntryType =");
  expect(start, "SystemEntryType not found in the plugin mirror").toBeGreaterThan(-1);
  const end = source.indexOf(";", start);
  expect(end, "unterminated SystemEntryType union").toBeGreaterThan(start);
  return [...source.slice(start, end).matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]);
}

describe("system-entry catalogue parity", () => {
  it("never lets the plugin declare a type the gateway would reject", () => {
    const gateway = new Set(readGatewayTypes());
    const mirrored = readPluginMirror();

    expect(mirrored.length).toBeGreaterThan(0);
    const unknownToGateway = mirrored.filter((type) => !gateway.has(type));
    // This is the silent direction: it compiles, then the gateway refuses the
    // delivery at runtime.
    expect(unknownToGateway).toEqual([]);
  });

  it("carries the cancelled-job coordinator stop on both sides", () => {
    // The type this test was written alongside. Named explicitly so removing it
    // from either file is a failure rather than a quietly shrinking list.
    expect(readGatewayTypes()).toContain("job-cancelled-stop");
    expect(readPluginMirror()).toContain("job-cancelled-stop");
  });

  it("keeps both lists free of duplicates", () => {
    for (const [label, values] of [
      ["gateway", readGatewayTypes()],
      ["plugin mirror", readPluginMirror()],
    ] as const) {
      expect({ label, unique: new Set(values).size }).toEqual({ label, unique: values.length });
    }
  });
});
