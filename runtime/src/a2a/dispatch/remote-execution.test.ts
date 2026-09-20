import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The feature flag, made movable for one test.
 *
 * `A2A_REMOTE_DISPATCH_AVAILABLE` is a constant section 01 left at false and
 * section 02 chunk B flips. Without a way to move it the `remote` arm of the
 * branch is unreachable and untested, which is exactly the state that lets a
 * flip discover its first bug in production. A getter, because the importing
 * module reads the binding at each access.
 */
const dispatch = vi.hoisted(() => ({ available: false }));
vi.mock("../contract.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../contract.js")>();
  return {
    ...original,
    get A2A_REMOTE_DISPATCH_AVAILABLE() {
      return dispatch.available;
    },
  };
});

import { resolveAgentChatTarget, type AgentChatToolContext } from "../../agents/team-chat/target.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { ensureSelfA2aPeer } from "../service.js";
import { createA2aGrant, registerA2aImportedAgent, revokeA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { setA2aTransport, type A2aTransport } from "../transport/types.js";
import { describeA2aExecutionRefusal, resolveA2aExecution } from "./remote-execution.js";

/**
 * Does this agent run here, and what does a caller do when it does not.
 *
 * The case that BITES is `never answers local for an agent that is not`. Every
 * local dispatch path asks this before it prepares a model, a workspace or a
 * session, so a single `local` for an `a2a` id is somebody else's agent running
 * on this machine under their name -- which is the whole of the resource
 * boundary, lost in one branch.
 *
 * The pins around it are the reasons, because a roster that says "unavailable"
 * and a person who cannot find out why is the defect section 01 closed at the
 * Connections page: revoked, pending, no transport, and a registration whose
 * chain is broken are four different things to do next.
 */

const REMOTE = createA2aTestKeys();

let env: A2aTestEnvironment;

const NOTHING: A2aTransport = {
  send: async () => ({ status: "refused", reason: "peer_unreachable" }),
  stream: async () => ({ status: "refused", reason: "peer_unreachable" }),
  resubscribe: async () => ({ status: "refused", reason: "peer_unreachable" }),
  cancel: async () => ({ status: "refused", reason: "peer_unreachable" }),
  fetchTask: async () => ({ status: "absent" as const }),
};

async function setUpImport(options?: { state?: "active" | "pending"; register?: boolean }) {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: peer.peerId, hostAgentId: "researcher" });
  const grant = await createA2aGrant({
    direction: "import",
    granteePeerId: self.peer.peerId,
    publicationId: publication.publicationId,
    state: options?.state ?? "active",
  });
  if (options?.register !== false) {
    await registerA2aImportedAgent({ localAgentId: "acme-researcher", grantId: grant.grantId });
  }
  env.writeAgentsConfig([{ id: "wanda" }, { id: "acme-researcher", runtime: { type: "a2a" } }]);
  return { grant };
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-execution-branch-");
});

afterEach(() => {
  setA2aTransport(null);
  dispatch.available = false;
  env.dispose();
});

describe("the remote execution branch", () => {
  // THE ONE THAT BITES.
  it("never answers local for an agent that is not", async () => {
    await setUpImport();
    // Refused in every combination of the two halves, and never local.
    expect(resolveA2aExecution("acme-researcher").kind).toBe("refused");
    setA2aTransport(NOTHING);
    expect(resolveA2aExecution("acme-researcher").kind).toBe("refused");
    setA2aTransport(null);
    dispatch.available = true;
    expect(resolveA2aExecution("acme-researcher").kind).toBe("refused");
    // And an ordinary local agent is untouched by any of it.
    expect(resolveA2aExecution("wanda")).toEqual({ kind: "local" });
    expect(resolveA2aExecution(undefined)).toEqual({ kind: "local" });
  });

  it("reaches the remote arm only when the flag and the transport agree", async () => {
    // Both halves, because they answer different questions: the constant says
    // the feature exists in this build, the binding says something in this
    // process can carry the work. Chunk B moves both in one edit.
    await setUpImport();
    dispatch.available = true;
    setA2aTransport(NOTHING);
    const decision = resolveA2aExecution("acme-researcher");
    expect(decision.kind).toBe("remote");
    expect(decision.kind === "remote" ? decision.target.localAgentId : null).toBe("acme-researcher");
    expect(decision.kind === "remote" ? decision.transport : null).toBe(NOTHING);
  });

  it("says no transport while nothing in this process can carry the work", async () => {
    await setUpImport();
    const decision = resolveA2aExecution("acme-researcher");
    expect(decision).toMatchObject({ kind: "refused", reason: "no_transport" });
    expect(decision.kind === "refused" ? decision.state : null).toEqual({
      status: "refused",
      reason: "no_transport",
    });
  });

  it("tells the truth on the next exchange after a revocation", async () => {
    // A live transport and a compiled-in feature do not outrank a person ending
    // the grant, and the reason changes from the transport's to the grant's.
    const { grant } = await setUpImport();
    dispatch.available = true;
    setA2aTransport(NOTHING);
    expect(resolveA2aExecution("acme-researcher").kind).toBe("remote");
    await revokeA2aGrant(grant.grantId);
    expect(resolveA2aExecution("acme-researcher")).toMatchObject({ kind: "refused", reason: "grant_revoked" });
  });

  it("distinguishes an unapproved grant from a revoked one", async () => {
    await setUpImport({ state: "pending" });
    dispatch.available = true;
    setA2aTransport(NOTHING);
    expect(resolveA2aExecution("acme-researcher")).toMatchObject({ kind: "refused", reason: "grant_pending" });
  });

  it("refuses an a2a registration whose chain is broken rather than running it here", async () => {
    await setUpImport({ register: false });
    dispatch.available = true;
    setA2aTransport(NOTHING);
    expect(resolveA2aExecution("acme-researcher")).toMatchObject({ kind: "refused", reason: "unmapped" });
  });

  it("words every refusal it can produce", async () => {
    const reasons = [
      "grant_revoked",
      "grant_pending",
      "no_transport",
      "unmapped",
      "unknown_grant",
      "unknown_publication",
      "unknown_peer",
      "nothing_to_send",
    ] as const;
    for (const reason of reasons) {
      const sentence = describeA2aExecutionRefusal(reason, "acme-researcher");
      expect(sentence).toContain("acme-researcher");
      expect(sentence.length).toBeGreaterThan(20);
    }
  });
});

describe("an explicit teammate call to an imported agent", () => {
  /**
   * Only the fields read before the branch. The branch is deliberately above
   * everything that needs a real config, a session store or a gateway, which is
   * what "before local preparation" means in practice.
   */
  const context = { restrictToSpawned: false } as unknown as AgentChatToolContext;

  it("refuses with the connection's real reason, not unknown agent", async () => {
    await setUpImport();
    const result = await resolveAgentChatTarget({ context, agentId: "acme-researcher" });
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain("cannot reach it yet");
    expect(result.ok ? "" : result.error).not.toContain("Unknown agent");
  });

  /**
   * THE REFUSAL THAT CHANGED WITH THE FLIP, and the reason this pin exists.
   *
   * Before the flip a reachable imported agent did not exist, so `no_transport`
   * was true on every surface. After it, a direct chat carries a turn and the
   * answer comes back -- and this surface still has nowhere to send one,
   * because everything past `resolveAgentChatTarget` addresses a LOCAL target
   * session. A person told "this instance cannot reach it" would go and look
   * for a broken connection that is working perfectly.
   */
  it("says the way in is missing, not the connection, once the connection works", async () => {
    await setUpImport();
    dispatch.available = true;
    setA2aTransport(NOTHING);
    const result = await resolveAgentChatTarget({ context, agentId: "acme-researcher" });
    expect(result.ok).toBe(false);
    const error = result.ok ? "" : result.error;
    expect(error).toContain("only a chat with it can reach it");
    expect(error).not.toContain("cannot reach it yet");
    expect(error).not.toContain("Unknown agent");
  });

  it("says revoked once the grant is revoked", async () => {
    const { grant } = await setUpImport();
    await revokeA2aGrant(grant.grantId);
    const result = await resolveAgentChatTarget({ context, agentId: "acme-researcher" });
    expect(result.ok ? "" : result.error).toContain("revoked");
  });
});
