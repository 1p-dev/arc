import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NON_WITHDRAWAL_CANCEL_REASONS } from "./inbox-model";

/**
 * The UI's copy of the runtime's cancel reasons that are not a withdrawal stays the runtime's list, reason for reason.
 * Read as text, so the UI never imports the runtime's sources (its image has none).
 */
const RUNTIME = path.join(process.cwd(), "..", "runtime", "src", "channels", "operator", "registry.ts");
const DECLARATION = /const INTERNAL_NON_WITHDRAWAL_CANCEL_REASONS[^=]*=\s*new Set\(\[([^\]]*)\]\)/;

describe("the UI's cancel reasons that are not a withdrawal", () => {
  it("are the runtime registry's, unchanged", () => {
    const text = readFileSync(RUNTIME, "utf8");
    const found = DECLARATION.exec(text);
    expect(found, `${RUNTIME} has no INTERNAL_NON_WITHDRAWAL_CANCEL_REASONS set`).not.toBeNull();
    const runtime = [...(found?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(runtime.length).toBeGreaterThan(0);
    expect([...NON_WITHDRAWAL_CANCEL_REASONS].sort()).toEqual([...runtime].sort());
  });
});
