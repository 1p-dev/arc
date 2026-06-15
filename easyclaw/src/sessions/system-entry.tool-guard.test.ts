import { describe, expect, it } from "vitest";
import {
  SYSTEM_ENTRY_TYPE_VALUES,
  normalizeSystemEntryMeta,
  systemForwardingPolicy,
} from "./system-entry.js";

/**
 * The `tool-guard` system entry surfaces a tool-failure guard intervention
 * (loop STOP / circuit-breaker abort / auto-load cap) as a first-class,
 * operator-visible + model-visible transcript entry (rendered as the
 * "Platform stepped in" GuardedCard). These lock in the two properties the
 * guard surfacing depends on.
 */
describe("tool-guard system entry type", () => {
  it("is a registered system entry type", () => {
    expect(SYSTEM_ENTRY_TYPE_VALUES).toContain("tool-guard");
  });

  it("forwards to the model by default so the agent sees the guard fired and stops", () => {
    // Not in SYSTEM_FORWARDING_POLICY => defaults to forwardToModel:true.
    expect(systemForwardingPolicy("tool-guard").forwardToModel).toBe(true);
  });

  it("round-trips through normalizeSystemEntryMeta with severity + structured data", () => {
    const meta = normalizeSystemEntryMeta({
      type: "tool-guard",
      severity: "warn",
      data: { guard: "circuit-breaker", kind: "unknown_tool", toolName: "oc_sessions_delete" },
    });
    expect(meta).toBeDefined();
    expect(meta?.type).toBe("tool-guard");
    expect(meta?.severity).toBe("warn");
    expect(meta?.forwardToModel).toBe(true);
    expect(meta?.data?.toolName).toBe("oc_sessions_delete");
  });
});
