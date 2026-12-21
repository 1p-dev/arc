import { describe, expect, it } from "vitest";
import {
  isPoolHarnessId as storeIsPoolHarnessId,
  normalizeAccountPoolAllowedHarnesses,
  POOL_HARNESS_IDS as STORE_POOL_HARNESS_IDS,
  POOL_NATIVE_HARNESS_ID as STORE_POOL_NATIVE_HARNESS_ID,
} from "../../agents/routing/pools-store.js";
import { createRoutingTool } from "../../agents/tools/routing.js";
import {
  isPoolHarnessId,
  normalizePoolAllowedHarnessesList,
  POOL_HARNESS_IDS,
  POOL_NATIVE_HARNESS_ID,
} from "./pool-harnesses.js";
import { HARNESS_IDS } from "./types.js";

describe("canon pool harnesses owner", () => {
  it("lists arc plus every built-in HarnessId and is re-exported by pools-store", () => {
    expect(POOL_NATIVE_HARNESS_ID).toBe("arc");
    expect(POOL_HARNESS_IDS).toEqual(["arc", ...HARNESS_IDS]);
    expect(STORE_POOL_NATIVE_HARNESS_ID).toBe(POOL_NATIVE_HARNESS_ID);
    expect(STORE_POOL_HARNESS_IDS).toBe(POOL_HARNESS_IDS);
    expect(storeIsPoolHarnessId).toBe(isPoolHarnessId);

    for (const id of POOL_HARNESS_IDS) {
      expect(isPoolHarnessId(id)).toBe(true);
    }
    expect(isPoolHarnessId("ARC")).toBe(false);
    expect(isPoolHarnessId("bogus")).toBe(false);
    expect(isPoolHarnessId(null)).toBe(false);
  });

  it("normalizes non-empty harness lists (trimmed, lower-cased, deduplicated) and refuses empty or unknown inputs", () => {
    expect(normalizePoolAllowedHarnessesList([" ARC ", "claude", "Claude", "antigravity"])).toEqual({
      ok: true,
      harnesses: ["arc", "claude", "antigravity"],
    });

    for (const [label, bad] of [
      ["non-array", "arc"],
      ["empty array", []],
      ["non-string entry", ["arc", 42]],
      ["unknown harness", ["arc", "bogus"]],
    ] as const) {
      const res = normalizePoolAllowedHarnessesList(bad);
      expect(res.ok, label).toBe(false);
      expect(() => normalizeAccountPoolAllowedHarnesses(bad), label).toThrow(
        /^invalid_account_pool_allowed_harnesses: /,
      );
    }
  });

  it("derives the routing tool allowedHarnesses parameter description from POOL_HARNESS_IDS", () => {
    const tool = createRoutingTool();
    const desc = tool.parameters.properties.allowedHarnesses.description;
    for (const id of POOL_HARNESS_IDS) {
      expect(desc).toContain(`'${id}'`);
    }
  });
});
