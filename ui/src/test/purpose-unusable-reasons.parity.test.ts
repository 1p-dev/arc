import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { unusableText } from "@/components/settings/model-lists/purposes";
import type { PurposeUnusableReason } from "@/gateway/modelPurposesApi";

/**
 * The runtime owns `PurposeUnusableReason` in
 * `runtime/src/gateway/server-methods/model-purposes.ts`, and the UI keeps a
 * mirror in `ui/src/gateway/modelPurposesApi.ts` with plain-English copy in
 * `unusableText`. This test keeps both in step with the runtime's union so a
 * new reason never falls through silently or shows a raw code.
 */

const RUNTIME_REASONS = [
  "not-connected",
  "switched-off",
  "unavailable",
  "needs-api-key",
  "not-for-others",
  "not-for-unattended",
  "only-when-picked",
  "not-in-pool",
] as const satisfies readonly PurposeUnusableReason[];

const UI_ONLY_LEGACY_REASONS = [
  "not-used-in-arc",
  "not_used_in_arc",
] as const satisfies readonly PurposeUnusableReason[];

type UncoveredUiReason = Exclude<
  PurposeUnusableReason,
  (typeof RUNTIME_REASONS)[number] | (typeof UI_ONLY_LEGACY_REASONS)[number]
>;
const allUiReasonsAccountedFor: [UncoveredUiReason] extends [never] ? true : never = true;

function extractUnionLiterals(source: string, typeName: string): string[] {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const match = new RegExp(`export\\s+type\\s+${typeName}\\s*=([^;]+);`).exec(withoutComments);
  expect(match, `expected exported type ${typeName}`).not.toBeNull();
  return [...(match?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((entry) => entry[1]);
}

describe("PurposeUnusableReason parity with runtime", () => {
  const runtimeSource = readFileSync(
    path.resolve(__dirname, "../../../runtime/src/gateway/server-methods/model-purposes.ts"),
    "utf8",
  );
  const uiSource = readFileSync(path.resolve(__dirname, "../gateway/modelPurposesApi.ts"), "utf8");

  it("matches every runtime PurposeUnusableReason in the UI union", () => {
    const runtimeReasons = extractUnionLiterals(runtimeSource, "PurposeUnusableReason");
    const uiReasons = extractUnionLiterals(uiSource, "PurposeUnusableReason");

    expect(allUiReasonsAccountedFor).toBe(true);
    expect(new Set(runtimeReasons).size).toBe(runtimeReasons.length);
    expect(new Set(uiReasons).size).toBe(uiReasons.length);
    expect(new Set(runtimeReasons)).toEqual(new Set(RUNTIME_REASONS));
    for (const reason of runtimeReasons) {
      expect(uiReasons, `UI PurposeUnusableReason is missing runtime reason "${reason}"`).toContain(reason);
    }
    const extraUiReasons = uiReasons.filter((reason) => !runtimeReasons.includes(reason));
    expect(new Set(extraUiReasons)).toEqual(new Set(UI_ONLY_LEGACY_REASONS));
  });

  it("gives every runtime reason plain-English copy in unusableText", () => {
    for (const reason of RUNTIME_REASONS) {
      const text = unusableText(reason);
      expect(text.length, `empty copy for ${reason}`).toBeGreaterThan(0);
      expect(text.endsWith("."), `copy for ${reason} should be a sentence`).toBe(true);
      expect(text, `copy for ${reason} should not echo the raw code`).not.toContain(reason);
      if (reason !== "not-connected") {
        expect(text, `copy for ${reason} should not fall back to Not connected.`).not.toBe("Not connected.");
      }
    }

    expect(unusableText("not-for-others")).toBe("Not used for other people's work.");
    expect(unusableText("not-for-unattended")).toBe("Not used for unattended work.");
    expect(unusableText("only-when-picked")).toBe(
      "Its account can't serve, and its other accounts are used only when you pick them.",
    );
    expect(unusableText("not-in-pool")).toBe("Not in this chat's account pool.");
    expect(unusableText(undefined)).toBe("Not connected.");
    expect(unusableText("toString" as PurposeUnusableReason)).toBe("Not connected.");
  });
});
