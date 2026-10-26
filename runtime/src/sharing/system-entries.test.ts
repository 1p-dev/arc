import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { finalizeSystemMessagesForModel, prepareSystemMessagesForModel } from "../agents/system-message-context.js";
import { resolveSystemEntryToolDisable } from "../engram/runtime-policy.js";
import { SYSTEM_ENTRY_TYPE_VALUES, systemEntryMemoryPolicy } from "../sessions/system-entry.js";
import { SHARE_SYSTEM_ENTRY_TYPES } from "./types.js";

function entry(type: string, text: string, data?: Record<string, unknown>): AgentMessage {
  return {
    role: "user",
    content: text,
    timestamp: 1,
    provenance: { kind: "internal_system" },
    playerOneSystem: { type, severity: "info", forwardToModel: true, ...(data ? { data } : {}) },
  } as unknown as AgentMessage;
}

describe("the four share entry types (D5)", () => {
  it("are in the catalogue, under no a2a- prefix", () => {
    for (const type of SHARE_SYSTEM_ENTRY_TYPES) {
      expect(SYSTEM_ENTRY_TYPE_VALUES).toContain(type);
      expect(type.startsWith("a2a-")).toBe(false);
    }
  });

  it.each(SHARE_SYSTEM_ENTRY_TYPES)("%s is omitted from memory", (type) => {
    expect(systemEntryMemoryPolicy(type)).toBe("omit");
  });

  it("lets only share-wake start a turn with the chat's tools", () => {
    const disable = (type: (typeof SHARE_SYSTEM_ENTRY_TYPES)[number]) =>
      resolveSystemEntryToolDisable({
        agentId: "general",
        lane: undefined,
        inputType: type,
        inputDataKind: undefined,
        admission: undefined,
      });
    expect(disable("share-wake")).toBeUndefined();
    expect(disable("share-announcement")).toBe(true);
    expect(disable("share-request")).toBe(true);
    expect(disable("share-notice")).toBe(true);
  });

  it("keeps a share-request card out of the model's copy and the notice in it", () => {
    const result = finalizeSystemMessagesForModel(
      prepareSystemMessagesForModel([
        entry("share-request", "Jake (Horizon) asks to join Agreement.", {
          source: "share-request",
          event: "requested",
          cardOnly: true,
        }),
        entry("share-notice", "Jake's agent joined Agreement.", { source: "share-notice", event: "member-joined" }),
      ]),
    );
    expect(result).toHaveLength(1);
    expect(JSON.stringify(result[0])).toContain("joined Agreement");
  });
});
