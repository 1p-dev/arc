/**
 * A connection that says it is the ACP bridge states nothing a turn could be widened by (T-inside-rule, trust
 * point 4). The bridge is known only by its own connect frame (`isAcpBridgeClient`, `chat.ts`), which any connection
 * can send, so its provenance is held to the bridge's own shape (`acp/translator.ts`, `buildSystemInputProvenance`).
 */

import { describe, expect, it } from "vitest";
import { acpBridgeProvenanceRefusal } from "./chat-acp-bridge.js";

/** What the bridge itself sends (`acp/translator.ts`). */
const BRIDGE_OWN = {
  kind: "external_user",
  originSessionId: "acp-session-1",
  sourceChannel: "acp",
  sourceTool: "player_one_acp",
} as const;

describe("acpBridgeProvenanceRefusal", () => {
  it("control: takes the bridge's own provenance, and none at all", () => {
    expect(acpBridgeProvenanceRefusal(BRIDGE_OWN)).toBeUndefined();
    expect(acpBridgeProvenanceRefusal({ kind: "external_user" })).toBeUndefined();
    expect(acpBridgeProvenanceRefusal(undefined)).toBeUndefined();
  });

  it("refuses every kind but an external user's", () => {
    for (const kind of ["inter_session", "internal_system", "remote_peer", "nonsense"]) {
      expect(acpBridgeProvenanceRefusal({ ...BRIDGE_OWN, kind }), kind).toMatch(/runtime's to stamp/);
    }
  });

  it("refuses every field the runtime stamps: an origin, a driver, jobs, makers, authors, a flow, the old marker", () => {
    for (const [field, value] of [
      ["origin", "operator"],
      ["driverSessionKey", "agent:main:main"],
      ["scheduledJobs", ["timer-1"]],
      ["scheduledJobMakers", { "timer-1": { writtenBy: "operator", timer: true } }],
      ["remoteAuthor", { kind: "agent", peerId: "mcp:acp:agent:arc-coder:acp:x" }],
      ["localAuthor", { kind: "owner" }],
      ["flow", { name: "f", runId: "r" }],
      ["sourceSessionKey", "agent:main:main"],
      ["continuationId", "c-1"],
      ["chain", { id: "c", hop: 1 }],
      ["treeWake", true],
      ["app", { name: "x" }],
    ] as const) {
      expect(acpBridgeProvenanceRefusal({ ...BRIDGE_OWN, [field]: value }), field).toMatch(field);
    }
  });

  it("refuses any channel but the bridge's, and anything that is not an object", () => {
    expect(acpBridgeProvenanceRefusal({ ...BRIDGE_OWN, sourceChannel: "telegram" })).toBeDefined();
    expect(acpBridgeProvenanceRefusal({ ...BRIDGE_OWN, sourceChannel: "mcp" })).toBeDefined();
    for (const value of [null, "external_user", 1, [BRIDGE_OWN]]) {
      expect(acpBridgeProvenanceRefusal(value), JSON.stringify(value)).toBeDefined();
    }
  });
});
