import { describe, expect, it } from "vitest";

import {
  agentRunsLocally,
  isRemoteAgent,
  remoteAgentControlPolicy,
  UNCLASSIFIED_AGENT_CONTROL_REASON,
} from "@/lib/agent-detail-policy";
import { a2aRefusalSentence } from "@/lib/a2a-refusals";
import {
  attemptsLeftWords,
  A2A_HUMAN_ONLY_RPC,
  A2A_RPC,
  importedUnavailableReason,
  counterpartPeerId,
  peerHosts,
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

  it("withholds the same controls from an agent whose kind never arrived", () => {
    // The two ways a row reaches a page with no kind: the gateway could not
    // classify the id, or a health ping rebuilt the roster from an event that
    // carries no roster facts. Both used to take the local branch, because the
    // gate was "not remote" rather than "known local".
    const policy = remoteAgentControlPolicy({});
    expect([...policy.hiddenTabs].sort()).toEqual(["Advanced", "Skills", "Task", "Workspace"]);
    // Not the shared-agent sentence: that one asserts another installation owns
    // these controls, which is a thing we do not know here.
    expect(policy.reason).toBe(UNCLASSIFIED_AGENT_CONTROL_REASON);
    expect(policy.reason).not.toBe(REMOTE_AGENT_CONTROL_REASON);
    // And it is not claimed to be remote either. Undescribed is its own answer.
    expect(policy.remote).toBe(false);
  });
});

describe("recognising an agent that runs HERE", () => {
  it("is not the negation of remote, and that is the whole point", () => {
    expect(agentRunsLocally({ executionKind: "embedded" })).toBe(true);
    expect(agentRunsLocally({ executionKind: "acp" })).toBe(true);
    expect(agentRunsLocally({ executionKind: "a2a" })).toBe(false);
    // Undescribed: neither predicate says yes, so a surface that offers a
    // local-only affordance offers nothing.
    expect(agentRunsLocally({})).toBe(false);
    expect(agentRunsLocally(null)).toBe(false);
    expect(isRemoteAgent({})).toBe(false);
  });
});

describe("why a shared agent cannot be used", () => {
  it("names the cause the runtime gave, and the three causes differ", () => {
    expect(importedUnavailableReason({ ...IMPORTED, reason: "grant_revoked" })).toMatch(/has ended/);
    expect(importedUnavailableReason({ ...IMPORTED, reason: "grant_pending" })).toMatch(/approve/);
    // The runtime's own word rendered, never a guess this page makes. It no
    // longer means the feature is missing: it means this installation cannot
    // carry the work, which is a different remedy.
    expect(importedUnavailableReason({ ...IMPORTED, reason: "no_transport" })).toMatch(
      /cannot reach shared agents/,
    );
  });

  it("does not collapse a broken chain into the same grey answer", () => {
    const unmapped = importedUnavailableReason({ ...IMPORTED, reason: "unmapped" });
    const unknownPeer = importedUnavailableReason({ ...IMPORTED, reason: "unknown_peer" });
    expect(unmapped).toMatch(/pair again/);
    expect(unknownPeer).toMatch(/pair again/);
    expect(unmapped).not.toBe(unknownPeer);
  });

  it("still says something when the runtime named no cause", () => {
    expect(importedUnavailableReason(IMPORTED)).toBeTruthy();
  });

  it("says nothing at all when the agent works", () => {
    expect(importedUnavailableReason({ ...IMPORTED, dispatchable: true })).toBeNull();
  });
});

describe("how many goes are left", () => {
  it("counts down rather than up, and names the last one", () => {
    expect(attemptsLeftWords({ attempts: 0, maxAttempts: 3 })).toBe("3 tries left");
    expect(attemptsLeftWords({ attempts: 1, maxAttempts: 3 })).toBe("2 tries left");
    expect(attemptsLeftWords({ attempts: 2, maxAttempts: 3 })).toBe("last try");
    // The request is gone by now, but a stale row must not read as "-1 tries".
    expect(attemptsLeftWords({ attempts: 3, maxAttempts: 3 })).toBe("no tries left");
  });
});

describe("the wire vocabulary the UI copies", () => {
  it("keeps entering a code, and the open confirmation click, out of a model's reach", () => {
    // Operator ruling, 2026-09-21: entering the code is the ONLY manual step of
    // a pairing. Showing the code of a request this installation made and
    // finishing the import are things its agent may do, so `pairCode` and
    // `pairClaim` left this list.
    //
    // `openConfirm` is a different animal: it is the CLICK behind
    // `a2a.open.requireConfirmation`, and the whole of what an operator who
    // sets that has asked for is a button a model cannot press.
    expect([...A2A_HUMAN_ONLY_RPC].sort()).toEqual(["a2a.open.confirm", "a2a.pair.approve"]);
    expect(A2A_HUMAN_ONLY_RPC).toContain(A2A_RPC.pairApprove);
    expect(A2A_HUMAN_ONLY_RPC).toContain(A2A_RPC.openConfirm);
    expect(A2A_HUMAN_ONLY_RPC).not.toContain(A2A_RPC.pairCode);
    expect(A2A_HUMAN_ONLY_RPC).not.toContain(A2A_RPC.pairClaim);
    // And the poll is deliberately NOT one: it reports the peer's answer and
    // imports nothing, which is why the page may run it on a beat.
    expect(A2A_HUMAN_ONLY_RPC).not.toContain(A2A_RPC.pairPoll);
    // Nor is opening a link, which is the ruling itself: an agent may do it.
    expect(A2A_HUMAN_ONLY_RPC).not.toContain(A2A_RPC.openCreate);
  });

  it("names an installation by the best name it truthfully has: a given name, then its host, then its key", () => {
    const peer = { peerId: "peer_1", keyId: "key_abcdef0123456789", label: "Nordvik", isSelf: false, createdAtMs: 0 };
    expect(peerName(peer, "peer_1", "nordvik.example")).toBe("Nordvik");
    expect(peerName({ ...peer, label: "  " }, "peer_1", "nordvik.example")).toBe("nordvik.example");
    expect(peerName({ ...peer, label: undefined }, "peer_1")).toBe("Installation key_abcd");
    expect(peerName(undefined, "peer_longid")).toBe("Installation peer_lon");
    // A row whose chain is broken names nobody rather than an empty id.
    expect(peerName(undefined, "")).toBe("Another installation");
    // And the key always rides along, because two may be given one name.
    expect(shortKeyId(peer.keyId)).toBe("key_abcdef012345…");
  });

  it("learns a host from what the lists already carry, and only the host", () => {
    const theirs = {
      publicationId: "pub_2",
      hostPeerId: "peer_1",
      hostAgentId: "planner",
      isLocal: false,
      cardUrl: "https://theirs.example:8443/__a2a__/agent/secret-internal-name",
      createdAtMs: 0,
    };
    const ours = { ...theirs, publicationId: "pub_1", hostPeerId: "peer_self", isLocal: true, cardUrl: "https://ours.example/x" };
    const asking = {
      requestId: "req_in",
      direction: "export" as const,
      granteePeerId: "peer_9",
      publicationId: "pub_1",
      attempts: 0,
      maxAttempts: 3,
      createdAtMs: 0,
      expiresAtMs: 1,
      holdsCode: false,
      returnOrigin: "https://asking.example",
    };
    const hosts = peerHosts([theirs, ours], [asking, { ...asking, requestId: "req_2", granteePeerId: "peer_8", returnOrigin: "not a url" }]);
    expect(Object.fromEntries(hosts)).toEqual({ peer_1: "theirs.example:8443", peer_9: "asking.example" });
    // Never this installation's own address, and never a path.
    expect(hosts.has("peer_self")).toBe(false);
    expect(JSON.stringify([...hosts])).not.toContain("secret-internal-name");
  });

  it("knows an approved installation by the address on its grant, which is what names one that asked us", () => {
    const approved = {
      grantId: "grant_1",
      direction: "export" as const,
      granteePeerId: "peer_7",
      granteeKind: "peer" as const,
      publicationId: "pub_1",
      state: "active" as const,
      createdAtMs: 0,
      returnOrigin: "https://asker.example",
    };
    const hosts = peerHosts(
      [],
      [],
      [
        approved,
        // Our own import names this installation as grantee, and an open link
        // names nobody: neither is an address for a peer.
        { ...approved, grantId: "grant_2", direction: "import", granteePeerId: "peer_self", returnOrigin: "https://self.example" },
        { ...approved, grantId: "grant_3", granteePeerId: "@open", granteeKind: "open", returnOrigin: "https://open.example" },
      ],
    );
    expect(Object.fromEntries(hosts)).toEqual({ peer_7: "asker.example" });
    expect(peerName({ peerId: "peer_7", keyId: "k7", isSelf: false, createdAtMs: 0 }, "peer_7", hosts.get("peer_7"))).toBe(
      "asker.example",
    );
  });

  it("knows which installation a row is about: the grantee of an import is this one", () => {
    const theirs = { publicationId: "pub_2", hostPeerId: "peer_1", hostAgentId: "planner", isLocal: false, createdAtMs: 0 };
    expect(counterpartPeerId({ direction: "export", granteePeerId: "peer_1" }, undefined)).toBe("peer_1");
    expect(counterpartPeerId({ direction: "import", granteePeerId: "peer_self" }, theirs)).toBe("peer_1");
    // A broken chain names nobody, never ourselves.
    expect(counterpartPeerId({ direction: "import", granteePeerId: "peer_self" }, undefined)).toBe("");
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

describe("a refusal, as a person reads it", () => {
  it("turns the runtime's token into something a person can act on", () => {
    // The handlers answer with the service's reason verbatim, so without this
    // the operator gets "invalid_code" at the moment they are being read a
    // code down the phone.
    // A mismatch used to mean a typo and nothing else. Since the code is
    // DERIVED from the exchange rather than chosen by one side, it means a typo
    // OR somebody in the middle, and the sentence says both in that order.
    expect(a2aRefusalSentence("invalid_code")).toMatch(/does not match/);
    expect(a2aRefusalSentence("invalid_code")).toMatch(/somebody may be in the middle/);
    expect(a2aRefusalSentence("too_many_attempts")).toMatch(/start again/);
    expect(a2aRefusalSentence("human_confirmation_required")).toMatch(/Only a person/);
    // The refusal that means stop rather than retry.
    expect(a2aRefusalSentence("peer_key_changed")).toMatch(/do not finish this/);
  });

  it("keeps the detail, which can be the other installation's own words", () => {
    // Structured: the runtime sent the token and the detail separately.
    expect(a2aRefusalSentence("peer_refused", "HTTP 409")).toBe(
      "The other installation turned this down. (HTTP 409)",
    );
    // Combined: the older shape, still what the parity pin exercises.
    expect(a2aRefusalSentence("peer_refused: no such publication")).toBe(
      "The other installation turned this down. (no such publication)",
    );
  });

  it("words the refusal the parity pin used to list as unsayable", () => {
    expect(a2aRefusalSentence("unknown_grant")).not.toBe("unknown_grant");
  });

  it("passes through anything it does not recognise, rather than swallowing it", () => {
    // A token this build has not heard of, and a sentence the runtime already
    // worded. Both must reach the operator unchanged.
    expect(a2aRefusalSentence("some_new_reason")).toBe("some_new_reason");
    expect(a2aRefusalSentence("Koden stemmer ikke.")).toBe("Koden stemmer ikke.");
    expect(a2aRefusalSentence("invalid a2a.publish params: agentId is required")).toBe(
      "invalid a2a.publish params: agentId is required",
    );
  });
});
