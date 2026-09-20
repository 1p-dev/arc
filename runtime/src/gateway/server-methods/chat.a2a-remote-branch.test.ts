import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "./types.js";

/**
 * A direct chat with an imported agent branches before anything local is built.
 *
 * The case that BITES is `never reaches the channel dispatcher`: everything
 * below that call builds LOCAL turn state -- the reply pipeline picks a model,
 * attachments are prepared, a workspace is resolved -- for an agent that runs on
 * another instance. `docs/architecture.md` requires the branch above all of it,
 * and `dispatchInboundMessage` is the observable line: if it is called, the
 * branch was taken too late or not at all.
 *
 * The second is the reason. Before this, `isAuthorizedSessionAgent` refused every
 * imported id centrally and `chat.send` answered "unknown agent id" for an agent
 * the roster plainly shows, which sends an operator looking for a registration
 * that is there.
 */

const dispatchSpy = vi.hoisted(() => vi.fn());

vi.mock("../../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: dispatchSpy,
}));

vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (rawKey: string) => ({
      cfg: { session: { mainKey: "main" } },
      storePath: "/tmp/does-not-matter/sessions.json",
      entry: { sessionId: "session-a2a-branch", sessionFile: "/tmp/does-not-matter/session.jsonl" },
      canonicalKey: rawKey,
    }),
  };
});

const { chatHandlers } = await import("./chat.js");
const { createA2aTestEnvironment, createA2aTestKeys } = await import("../../a2a/a2a.test-helpers.js");
const { ensureSelfA2aPeer } = await import("../../a2a/service.js");
const { createA2aGrant, registerA2aImportedAgent, revokeA2aGrant } = await import("../../a2a/store/grants.js");
const { upsertA2aPeer } = await import("../../a2a/store/peers.js");
const { upsertA2aPublishedAgent } = await import("../../a2a/store/publications.js");
const { openA2aContext } = await import("../../a2a/store/contexts.js");
const { a2aHostedSessionKey } = await import("../../a2a/conversation/admission.js");
const { A2A_LOCAL_ONLY_RETURN_ROUTE } = await import("../../a2a/conversation/return-route.js");

type A2aTestEnvironment = ReturnType<typeof createA2aTestEnvironment>;

const REMOTE = createA2aTestKeys();

let env: A2aTestEnvironment;

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

async function sendTo(sessionKey: string) {
  const respond = vi.fn();
  await chatHandlers["chat.send"]({
    params: { sessionKey, message: "are the numbers ready?", idempotencyKey: `send-${Math.random()}` },
    respond: respond as never,
    req: { type: "req", id: "1", method: "chat.send" },
    client: null,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  return respond;
}

async function setUpImport() {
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
    state: "active",
  });
  await registerA2aImportedAgent({ localAgentId: "acme-researcher", grantId: grant.grantId });
  env.writeAgentsConfig([{ id: "wanda" }, { id: "acme-researcher", runtime: { type: "a2a" } }]);
  return { grant };
}

beforeEach(() => {
  dispatchSpy.mockReset();
  env = createA2aTestEnvironment("a2a-chat-branch-");
});

afterEach(() => {
  env.dispose();
});

describe("chat.send and an imported agent", () => {
  // THE ONE THAT BITES.
  it("never reaches the channel dispatcher", async () => {
    await setUpImport();
    const respond = await sendTo("agent:acme-researcher:main");
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ message: expect.any(String) }));
  });

  it("refuses with the connection's reason rather than unknown agent", async () => {
    await setUpImport();
    const respond = await sendTo("agent:acme-researcher:main");
    const error = respond.mock.calls[0]?.[2] as { message?: string; details?: { reason?: string } } | undefined;
    expect(error?.details?.reason).toBe("no_transport");
    expect(error?.message).toContain("cannot reach it yet");
    expect(error?.message).not.toContain("unknown agent id");
  });

  /**
   * THE HOSTING SIDE, which is the same chat seen from the other instance.
   *
   * A peer opened this conversation with an agent this instance published, and
   * this instance cannot yet begin a message into it -- that needs the
   * requester's return origin off the signed pairing request. Running the local
   * turn is the worst answer available: the person watches a reply the peer
   * never sees, and with a task stream open their words leave anyway, inside
   * the AGENT's next projected reply and attributed to the agent.
   */
  it("refuses a person writing into a conversation the peer started", async () => {
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error("self peer unavailable");
    }
    const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
    const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: "wanda" });
    const grant = await createA2aGrant({
      direction: "export",
      granteePeerId: peer.peerId,
      publicationId: publication.publicationId,
      state: "active",
    });
    env.writeAgentsConfig([{ id: "wanda" }]);
    const sessionKey = a2aHostedSessionKey({ localAgentId: "wanda", contextKey: "ctx-hosted" });
    await openA2aContext({
      grantId: grant.grantId,
      role: "server",
      peerContextId: "ctx-hosted",
      localSessionKey: sessionKey,
      localAgentId: "wanda",
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });

    const respond = await sendTo(sessionKey);
    const error = respond.mock.calls[0]?.[2] as { message?: string; details?: { reason?: string } } | undefined;
    expect(error?.details?.reason).toBe("no_return_channel");
    expect(error?.message).toContain("nothing written here reaches it yet");
    expect(dispatchSpy).not.toHaveBeenCalled();

    // Control: the SAME agent's ordinary chat is untouched, so the refusal is
    // about this conversation and not about a published agent.
    dispatchSpy.mockReset();
    const ordinary = await sendTo("agent:wanda:main");
    const ordinaryError = ordinary.mock.calls[0]?.[2] as { details?: { reason?: string } } | undefined;
    expect(ordinaryError?.details?.reason).not.toBe("no_return_channel");
  });

  it("says revoked once a person has revoked the grant", async () => {
    const { grant } = await setUpImport();
    await revokeA2aGrant(grant.grantId);
    const respond = await sendTo("agent:acme-researcher:main");
    const error = respond.mock.calls[0]?.[2] as { details?: { reason?: string } } | undefined;
    expect(error?.details?.reason).toBe("grant_revoked");
    expect(dispatchSpy).not.toHaveBeenCalled();
  });
});
