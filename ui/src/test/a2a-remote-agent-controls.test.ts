import { describe, expect, it } from "vitest";

import { isRemoteAgent, remoteAgentControlPolicy } from "@/lib/agent-detail-policy";
import {
  A2A_HUMAN_ONLY_RPC,
  A2A_RPC,
  importedUnavailableReason,
  peerName,
  publicationName,
  shortKeyId,
  REMOTE_AGENT_CONTROL_REASON,
} from "@/lib/a2a-connections";

/**
 * The honesty rules the shared-agent UI hangs on, away from any component.
 *
 * Each of these has a way of being quietly wrong: a remote agent recognised by
 * its id instead of its execution kind, a control page that hides a tab and
 * says nothing, an unusable agent that reports no reason, and a code method
 * that drifts out of the human-only pair.
 */

const IMPORTED = {
  localAgentId: "a2a:peer_1:planner",
  grantId: "grant_2",
  peerId: "peer_1",
  publicationId: "pub_2",
  dispatchable: false,
  createdAtMs: 0,
};

describe("recognising an agent that runs somewhere else", () => {
  it("reads the execution kind, not the name", () => {
    expect(isRemoteAgent({ executionKind: "a2a" })).toBe(true);
    expect(isRemoteAgent({ executionKind: "embedded" })).toBe(false);
    expect(isRemoteAgent({ executionKind: "acp" })).toBe(false);
    // A kind this build does not know arrives as undefined, and an unknown
    // kind must never be treated as local.
    expect(isRemoteAgent({})).toBe(false);
    expect(isRemoteAgent(null)).toBe(false);
  });
});

describe("what a shared agent's page may offer", () => {
  it("takes away the tabs whose controls belong to the host, and says why", () => {
    const policy = remoteAgentControlPolicy({ executionKind: "a2a" });
    expect(policy.remote).toBe(true);
    // Model, effort, tools and memory all live under Advanced; files under
    // Workspace. Info and Projects stay: local project membership is allowed
    // and grants no local access.
    expect([...policy.hiddenTabs].sort()).toEqual(["Advanced", "Skills", "Task", "Workspace"]);
    expect(policy.hiddenTabs).not.toContain("Info");
    expect(policy.hiddenTabs).not.toContain("Projects");
    expect(policy.reason).toBe(REMOTE_AGENT_CONTROL_REASON);
  });

  it("leaves a local agent alone", () => {
    const policy = remoteAgentControlPolicy({ executionKind: "embedded" });
    expect(policy).toEqual({ remote: false, hiddenTabs: [], reason: null });
  });
});

describe("why a shared agent cannot be used", () => {
  it("names the cause the runtime gave", () => {
    expect(importedUnavailableReason({ ...IMPORTED, reason: "grant_revoked" })).toMatch(/has ended/);
    expect(importedUnavailableReason({ ...IMPORTED, reason: "grant_pending" })).toMatch(/approve/);
  });

  it("still says something when the runtime named no cause", () => {
    // Every imported agent is in this state until the conversation work lands.
    // Silence here would read as a bug in the roster.
    expect(importedUnavailableReason(IMPORTED)).toMatch(/cannot be messaged/);
  });

  it("says nothing at all when the agent works", () => {
    expect(importedUnavailableReason({ ...IMPORTED, dispatchable: true })).toBeNull();
  });
});

describe("the wire vocabulary the UI copies", () => {
  it("keeps the code methods in the human-only pair", () => {
    expect([...A2A_HUMAN_ONLY_RPC].sort()).toEqual(["a2a.pair.approve", "a2a.pair.code"]);
    expect(A2A_HUMAN_ONLY_RPC).toContain(A2A_RPC.pairCode);
    expect(A2A_HUMAN_ONLY_RPC).toContain(A2A_RPC.pairApprove);
  });

  it("names a peer by its label and always shows enough key to tell two apart", () => {
    const peer = { peerId: "peer_1", keyId: "key_abcdef0123456789", label: "Nordvik", isSelf: false, createdAtMs: 0 };
    expect(peerName(peer, "peer_1")).toBe("Nordvik");
    expect(peerName({ ...peer, label: "  " }, "peer_1")).toBe("Instance key_abcd");
    expect(peerName(undefined, "peer_longid")).toBe("Instance peer_lon");
    expect(shortKeyId(peer.keyId)).toBe("key_abcdef012345…");
  });

  it("falls back to the host's own agent id when a publication has no name", () => {
    const publication = {
      publicationId: "pub_2",
      hostPeerId: "peer_1",
      hostAgentId: "planner",
      isLocal: false,
      createdAtMs: 0,
    };
    expect(publicationName(publication, "pub_2")).toBe("planner");
    expect(publicationName({ ...publication, displayName: "Planner" }, "pub_2")).toBe("Planner");
    expect(publicationName(undefined, "pub_2abcdef")).toBe("Agent pub_2abc");
  });
});
