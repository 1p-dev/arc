import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import { buildGatewaySessionRow } from "./session-utils.js";

// The session list carries a chat's own pool (what was stored), so a page can read an explicit override and the
// helper flag without a second request. The pool in force comes from `routing.test`, never from the row.

function row(entry: Partial<SessionEntry>) {
  return buildGatewaySessionRow({
    cfg: {},
    storePath: "/tmp/player-one-session-pool/sessions.json",
    store: {},
    key: "agent:main:aa:pool-chat",
    entry: { sessionId: "s1", updatedAt: 1, modelProvider: "anthropic", model: "claude-x", ...entry } as SessionEntry,
    includeRelationships: false,
    includeTranscriptUsageFallback: false,
  });
}

describe("a session list row's pool fields", () => {
  it("carries the stored pool, who assigned it and whether helpers inherit it", () => {
    expect(row({ poolId: "g1", poolAssignedBy: "operator", poolCoversChildren: false })).toMatchObject({
      poolId: "g1",
      poolAssignedBy: "operator",
      poolCoversChildren: false,
    });
    expect(row({ poolId: "g1", poolAssignedBy: "inherited" })).toMatchObject({
      poolId: "g1",
      poolAssignedBy: "inherited",
    });
  });

  it("leaves a flag the entry does not store off the row", () => {
    const projected = row({ poolId: "g1", poolAssignedBy: "agent" });
    expect(projected).not.toHaveProperty("poolCoversChildren");
    expect(row({ poolId: "g1" })).not.toHaveProperty("poolAssignedBy");
  });

  it("has no pool fields for a chat with no pool of its own", () => {
    const projected = row({});
    expect(projected).not.toHaveProperty("poolId");
    expect(projected).not.toHaveProperty("poolAssignedBy");
    expect(projected).not.toHaveProperty("poolCoversChildren");
  });

  it("does not report an assigner or flag the entry keeps after its pool was cleared", () => {
    const projected = row({ poolAssignedBy: "operator", poolCoversChildren: true });
    expect(projected).not.toHaveProperty("poolId");
    expect(projected).not.toHaveProperty("poolAssignedBy");
    expect(projected).not.toHaveProperty("poolCoversChildren");
  });
});
