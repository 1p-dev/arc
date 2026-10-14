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
 *
 * The last block is the branch TAKEN, with a transport bound, which is the only
 * state a browser's send reaches. `chat.stop-remote-half.test.ts` could not see
 * the stop case there: its chat is a local agent's, which never takes this
 * branch. That door still matters, for a local agent whose teammate is remote.
 */

const dispatchSpy = vi.hoisted(() => vi.fn());
const sendSpy = vi.hoisted(() => vi.fn());
const cancelSpy = vi.hoisted(() => vi.fn());
/** What the session record holds beyond its id, movable for the one case that reads it. */
const sessionRecord = vi.hoisted(() => ({ extra: {} as Record<string, unknown> }));

vi.mock("../../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: dispatchSpy,
}));

vi.mock("../../a2a/conversation/outbound.js", () => ({
  sendA2aConversationMessage: sendSpy,
}));

vi.mock("../../a2a/conversation/cancel.js", () => ({
  cancelA2aDirectChatTurns: cancelSpy,
}));

vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (rawKey: string) => ({
      cfg: { session: { mainKey: "main" } },
      storePath: "/tmp/does-not-matter/sessions.json",
      entry: {
        sessionId: "session-a2a-branch",
        sessionFile: "/tmp/does-not-matter/session.jsonl",
        ...sessionRecord.extra,
      },
      canonicalKey: rawKey,
    }),
  };
});

const { chatHandlers, resolveChatActivitySnapshot } = await import("./chat.js");
const { createA2aTestEnvironment, createA2aTestKeys } = await import("../../a2a/a2a.test-helpers.js");
const { ensureSelfA2aPeer } = await import("../../a2a/service.js");
const { createA2aGrant, registerA2aImportedAgent, revokeA2aGrant } = await import("../../a2a/store/grants.js");
const { upsertA2aPeer } = await import("../../a2a/store/peers.js");
const { upsertA2aPublishedAgent } = await import("../../a2a/store/publications.js");
const { openA2aContext } = await import("../../a2a/store/contexts.js");
const { a2aHostedSessionKey } = await import("../../a2a/conversation/admission.js");
const { A2A_LOCAL_ONLY_RETURN_ROUTE } = await import("../../a2a/conversation/return-route.js");
const { setA2aTransport } = await import("../../a2a/transport/types.js");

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
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

/** The browser, and something that is not: only the first keeps an outbox to acknowledge. */
const BROWSER = {
  connId: "conn-1",
  connect: { client: { id: "player-one-control-ui" }, device: { id: "device-1" }, scopes: ["operator.write"] },
};
const NOT_A_BROWSER = { ...BROWSER, connect: { ...BROWSER.connect, client: { id: "cli" } } };

async function sendTo(
  sessionKey: string,
  options?: { message?: string; idempotencyKey?: string; client?: typeof BROWSER },
) {
  const respond = vi.fn();
  await chatHandlers["chat.send"]({
    params: {
      sessionKey,
      message: options?.message ?? "are the numbers ready?",
      idempotencyKey: options?.idempotencyKey ?? `send-${Math.random()}`,
    },
    respond: respond as never,
    req: { type: "req", id: "1", method: "chat.send" },
    client: (options?.client ?? null) as never,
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
  sessionRecord.extra = {};
  sendSpy.mockReset();
  sendSpy.mockResolvedValue({ status: "started", context: { contextKey: "ctx-1" } });
  cancelSpy.mockReset();
  cancelSpy.mockResolvedValue({ requested: 0, settled: 0, unreachable: 0, notYours: 0 });
  env = createA2aTestEnvironment("a2a-chat-branch-");
});

afterEach(() => {
  setA2aTransport(null);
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
    // It says where the way in IS: a person writes to their agent privately
    // from the chat itself (`chat.appendMessage`), and that is answered.
    expect(error?.message).toContain("Write to your agent privately from the chat itself");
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

  /**
   * THE BRANCH TAKEN. A transport is bound, so the agent resolves `remote` and
   * the message goes to `sendA2aConversationMessage`, mocked here because what
   * is pinned is what this handler hands it and what it answers.
   */
  describe("with a transport bound", () => {
    const REMOTE_CHAT = "agent:acme-researcher:main";

    beforeEach(async () => {
      await setUpImport();
      setA2aTransport({} as never);
    });

    it("gives the browser's row its client id, so the browser can retire its own copy", async () => {
      const respond = await sendTo(REMOTE_CHAT, { idempotencyKey: "row-1", client: BROWSER });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0]?.[0]).toMatchObject({ idempotencyKey: "row-1", clientMessageId: "row-1" });
      expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ status: "started", contextKey: "ctx-1" }));
    });

    it("gives no client id to a caller that keeps no outbox", async () => {
      await sendTo(REMOTE_CHAT, { idempotencyKey: "row-2", client: NOT_A_BROWSER });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0]?.[0]).not.toHaveProperty("clientMessageId");
    });

    it("stops the turn on the other instance when stop is typed, and sends the peer nothing", async () => {
      const respond = await sendTo(REMOTE_CHAT, { message: "/stop", client: BROWSER });
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(cancelSpy.mock.calls[0]?.[0]).toMatchObject({
        sessionKey: REMOTE_CHAT,
        requester: { connId: "conn-1", deviceId: "device-1" },
      });
      expect(sendSpy).not.toHaveBeenCalled();
      expect(respond).toHaveBeenCalledWith(true, { ok: true, aborted: false, runIds: [] });
    });

    it("tells the chat until when a reply is still expected, and null when none is", async () => {
      // Stop leaves nothing in the transcript and nothing fires when the window
      // passes, so this is the only way the chat learns it has stopped waiting.
      expect((await resolveChatActivitySnapshot(REMOTE_CHAT, createContext())).a2aRepliesAllowedUntil).toBeNull();
      sessionRecord.extra = { a2aRepliesAllowedUntil: 1_790_000_000_000 };
      expect((await resolveChatActivitySnapshot(REMOTE_CHAT, createContext())).a2aRepliesAllowedUntil).toBe(
        1_790_000_000_000,
      );
    });

    it("lifts the attachment manifest out of what crosses, and keeps the whole message for the person's own chat", async () => {
      const manifest =
        '<chat-attachments>[{"workspaceId":"ws-main","path":"attachments/2026/sep/21/q3.csv","fileName":"q3.csv","mimeType":"text/csv","size":2048}]</chat-attachments>';
      const message = `the numbers, attached\n\n${manifest}`;
      await sendTo(REMOTE_CHAT, { message, client: BROWSER });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      const handed = sendSpy.mock.calls[0]?.[0] as { text: string; localText: string; prepareFiles?: unknown };
      // STRUCTURE, through the manifest's one codec: what may cross holds no manifest at all.
      expect(handed.text).toBe("the numbers, attached");
      expect(handed.text).not.toContain("chat-attachments");
      expect(handed.localText).toBe(message);
      expect(handed.prepareFiles).toBeTypeOf("function");
    });

    it("hands over files with no words as an EMPTY crossing text, never as the manifest", async () => {
      const manifest =
        '<chat-attachments>[{"workspaceId":"ws-main","path":"a.png","fileName":"a.png","mimeType":"image/png","size":10}]</chat-attachments>';
      await sendTo(REMOTE_CHAT, { message: manifest, client: BROWSER });
      expect(sendSpy.mock.calls[0]?.[0]).toMatchObject({ text: "", localText: manifest });
    });

    it("control: an ordinary sentence cancels nothing", async () => {
      await sendTo(REMOTE_CHAT, { client: BROWSER });
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
  });
});
