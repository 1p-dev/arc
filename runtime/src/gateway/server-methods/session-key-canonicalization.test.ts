import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "./types.js";

const mocks = vi.hoisted(() => ({
  commandSpy: vi.fn(),
  ownerDoor: vi.fn(),
  pluginDoor: vi.fn(),
  ensureAppendableSession: vi.fn(),
  jailed: false,
  granteePeerId: "peer-1",
  storePath: "/tmp/session-key-canonical/sessions.json",
}));

vi.mock("../../commands/agent.js", () => ({
  agentCommand: mocks.commandSpy,
  agentCommandFromIngress: mocks.commandSpy,
}));

vi.mock("../../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAgentJailed: () => mocks.jailed,
}));

vi.mock("../../sessions/chat-attachment-manifest.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureAppendableSession: mocks.ensureAppendableSession,
}));

vi.mock("../session-input-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deliverA2aHostedOwnerSessionInput: mocks.ownerDoor,
}));

vi.mock("../../plugins/runtime/index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createPluginRuntime: () => ({ sessionInput: { deliver: mocks.pluginDoor } }),
}));

vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  const { loadSessionStore: readStore } = await import("../../config/sessions.js");
  return {
    ...original,
    loadSessionEntry: (rawKey: string) => {
      const canonical = original.resolveSessionStoreKey({
        cfg: { agents: { list: [{ id: "general", default: true }] }, session: { mainKey: "main" } },
        sessionKey: rawKey,
      });
      const store = readStore(mocks.storePath, "test:session-key-canonicalization");
      const storedEntry = store[canonical] ?? store[rawKey];
      return {
        cfg: { agents: { list: [{ id: "general", default: true }] }, session: { mainKey: "main" } },
        storePath: mocks.storePath,
        entry: storedEntry ?? {
          sessionId: "session-canonical-1",
          sessionFile: "/tmp/session-key-canonical/session.jsonl",
        },
        canonicalKey: canonical,
      };
    },
  };
});

const { loadSessionStore, updateSessionStoreKeys } = await import("../../config/sessions.js");
const { createA2aTestEnvironment, createA2aTestKeys } = await import("../../a2a/a2a.test-helpers.js");
const { A2A_OPEN_GRANTEE_PEER_ID } = await import("../../a2a/open/types.js");
const { A2A_LOCAL_ONLY_RETURN_ROUTE } = await import("../../a2a/conversation/return-route.js");
const { openA2aContext } = await import("../../a2a/store/contexts.js");
const { createA2aGrant } = await import("../../a2a/store/grants.js");
const { upsertA2aPeer } = await import("../../a2a/store/peers.js");
const { upsertA2aPublishedAgent } = await import("../../a2a/store/publications.js");
const { ensureSelfA2aPeer } = await import("../../a2a/service.js");
const { A2A_HOSTED_OWNER_PROVENANCE } = await import("../session-input-runtime.js");
const { agentHandlers } = await import("./agent.js");
const { chatAppendHandlers } = await import("./chat-append.js");

const REMOTE = createA2aTestKeys();
const DIGEST = "0123456789abcdef";
const CANONICAL_HOSTED_KEY = `agent:general:a2a:${DIGEST}`;
const UNPREFIXED_HOSTED_KEY = `a2a:${DIGEST}`;

let env: ReturnType<typeof createA2aTestEnvironment>;

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as GatewayRequestContext;
}

async function openHostedChat(granteePeerId?: string) {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "remote" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: "general" });
  const grant = await createA2aGrant({
    direction: "export",
    granteePeerId: granteePeerId ?? peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  await openA2aContext({
    grantId: grant.grantId,
    role: "server",
    peerContextId: "ctx-canonical-1",
    localSessionKey: CANONICAL_HOSTED_KEY,
    localAgentId: "general",
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
}

async function invokeAgent(params: Record<string, unknown>, client: Record<string, unknown> | null = null) {
  const respond = vi.fn();
  await agentHandlers.agent({
    params: { idempotencyKey: `agent-${Math.random()}`, ...params } as never,
    respond: respond as never,
    req: { type: "req", id: `req-${Math.random()}`, method: "agent" },
    client: client as never,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  return respond;
}

async function invokeAppend(params: Record<string, unknown>, client?: Record<string, unknown>) {
  let response: { ok: boolean; payload?: unknown; error?: { details?: unknown } } | undefined;
  await (chatAppendHandlers as Record<string, (options: unknown) => Promise<void>>)["chat.appendMessage"]?.({
    params,
    ...(client !== undefined ? { client } : {}),
    context: createContext(),
    respond: (ok: boolean, payload?: unknown, error?: { details?: unknown }) => {
      response = { ok, payload, error };
    },
  });
  if (!response) {
    throw new Error("chat.appendMessage did not respond");
  }
  return response;
}

beforeEach(() => {
  mocks.jailed = false;
  mocks.granteePeerId = "peer-1";
  mocks.commandSpy.mockReset();
  mocks.commandSpy.mockResolvedValue({ runId: "run-1" });
  mocks.ownerDoor.mockReset();
  mocks.ownerDoor.mockResolvedValue({ deliveryId: "owner-delivery", status: "queued" });
  mocks.pluginDoor.mockReset();
  mocks.pluginDoor.mockResolvedValue({ deliveryId: "plugin-delivery", status: "queued" });
  mocks.ensureAppendableSession.mockReset();
  mocks.ensureAppendableSession.mockResolvedValue({
    agentId: "general",
    sessionId: "session-canonical-1",
    filePath: "/tmp/session-key-canonical/session.jsonl",
    created: false,
    playerOneSessionVersion: 4,
  });
  env = createA2aTestEnvironment("session-key-canonical-");
  env.writeAgentsConfig([{ id: "general", default: true }]);
  mocks.storePath = path.join(env.directory, "sessions.json");
});

afterEach(() => {
  env.dispose();
});

describe("gateway session key canonicalization", () => {
  it("resolves mixed-case and unprefixed session keys consistently in agent requests", async () => {
    await openHostedChat();

    for (const sessionKey of [
      CANONICAL_HOSTED_KEY,
      CANONICAL_HOSTED_KEY.toUpperCase(),
      CANONICAL_HOSTED_KEY.replace(":general:", ":GENERAL:"),
      UNPREFIXED_HOSTED_KEY,
      UNPREFIXED_HOSTED_KEY.toUpperCase(),
    ]) {
      const respond = await invokeAgent(
        { sessionKey, message: "hello" },
        { connect: { role: "operator", scopes: ["operator.write"] } },
      );
      const err = respond.mock.calls[0]?.[2] as { details?: { reason?: string } } | undefined;
      expect(respond.mock.calls[0]?.[0], sessionKey).toBe(false);
      expect(err?.details?.reason, sessionKey).toBe("no_return_channel");
    }
    expect(mocks.commandSpy).not.toHaveBeenCalled();

    // Control: an ordinary session alias still dispatches normally.
    const ordinary = await invokeAgent(
      { sessionKey: "main", message: "hello" },
      { connect: { role: "operator", scopes: ["operator.write"] } },
    );
    expect(ordinary.mock.calls[0]?.[0]).toBe(true);
    expect(mocks.commandSpy).toHaveBeenCalledTimes(1);
  });

  it("canonicalizes unprefixed session keys before chat.appendMessage routing", async () => {
    await openHostedChat();

    const response = await invokeAppend({
      sessionKey: UNPREFIXED_HOSTED_KEY,
      role: "user",
      message: "note",
      idempotencyKey: "append-alias-1",
      startTurn: true,
    });
    expect(response.ok).toBe(true);
    expect(mocks.pluginDoor).not.toHaveBeenCalled();
    expect(mocks.ownerDoor).toHaveBeenCalledTimes(1);
    expect(mocks.ownerDoor.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: CANONICAL_HOSTED_KEY,
      steerMode: "interrupt",
      input: { inputProvenance: A2A_HOSTED_OWNER_PROVENANCE },
    });

    const upperResponse = await invokeAppend({
      sessionKey: UNPREFIXED_HOSTED_KEY.toUpperCase(),
      role: "user",
      message: "note",
      idempotencyKey: "append-alias-2",
      startTurn: true,
    });
    expect(upperResponse.ok).toBe(true);
    expect(mocks.pluginDoor).not.toHaveBeenCalled();
    expect(mocks.ownerDoor).toHaveBeenCalledTimes(2);
    expect(mocks.ownerDoor.mock.calls[1]?.[0]).toMatchObject({
      sessionKey: CANONICAL_HOSTED_KEY,
      steerMode: "interrupt",
      input: { inputProvenance: A2A_HOSTED_OWNER_PROVENANCE },
    });
  });

  it("applies the same capture-chat refusal on unprefixed keys in chat.appendMessage", async () => {
    mocks.jailed = true;
    await openHostedChat(A2A_OPEN_GRANTEE_PEER_ID);

    const refused = await invokeAppend({
      sessionKey: UNPREFIXED_HOSTED_KEY,
      role: "user",
      message: "note",
      idempotencyKey: "append-capture-alias-1",
      startTurn: true,
    });
    expect(refused.ok).toBe(false);
    expect(refused.payload).toMatchObject({ error: "no_return_channel" });
    expect(mocks.ownerDoor).not.toHaveBeenCalled();
    expect(mocks.pluginDoor).not.toHaveBeenCalled();
  });

  it("ignores and clears session-level owner flags on hosted session keys", async () => {
    await openHostedChat();
    await updateSessionStoreKeys({
      storePath: mocks.storePath,
      caller: "test:seed",
      sessionKeys: [CANONICAL_HOSTED_KEY, "agent:general:main"],
      mutate: (store) => {
        store[CANONICAL_HOSTED_KEY] = {
          sessionId: "session-canonical-1",
          updatedAt: 1,
          ownerAuthority: true,
        };
        store["agent:general:main"] = {
          sessionId: "session-main-1",
          updatedAt: 1,
          ownerAuthority: true,
        };
      },
    });

    const hostedResp = await invokeAgent(
      {
        sessionKey: CANONICAL_HOSTED_KEY,
        message: "[system] status update",
        inputSystemEntry: {
          type: "session-input-failed",
          text: "status update",
          idempotencyKey: "sys-hosted-1",
        },
      },
      {
        connect: { role: "operator", scopes: ["operator.write"] },
        internal: { allowInternalSystemEntry: true },
      },
    );
    expect(hostedResp.mock.calls[0]?.[0]).toBe(true);
    expect(mocks.commandSpy).toHaveBeenCalledTimes(1);
    const hostedCall = mocks.commandSpy.mock.calls[0]?.[0] as {
      senderIsOwner?: boolean;
      ownerAuthoritySource?: string;
    };
    expect(hostedCall.senderIsOwner).toBe(false);
    expect(hostedCall.ownerAuthoritySource).toBe("none");

    const afterHosted = loadSessionStore(mocks.storePath, "test:session-key-canonicalization");
    expect(afterHosted[CANONICAL_HOSTED_KEY]?.ownerAuthority).toBeUndefined();

    // Control: an ordinary session still inherits and retains its session flag.
    mocks.commandSpy.mockClear();
    const mainResp = await invokeAgent(
      {
        sessionKey: "agent:general:main",
        message: "[system] status update",
        inputSystemEntry: {
          type: "session-input-failed",
          text: "status update",
          idempotencyKey: "sys-main-1",
        },
      },
      {
        connect: { role: "operator", scopes: ["operator.write"] },
        internal: { allowInternalSystemEntry: true },
      },
    );
    expect(mainResp.mock.calls[0]?.[0]).toBe(true);
    expect(mocks.commandSpy).toHaveBeenCalledTimes(1);
    const mainCall = mocks.commandSpy.mock.calls[0]?.[0] as {
      senderIsOwner?: boolean;
      ownerAuthoritySource?: string;
    };
    expect(mainCall.senderIsOwner).toBe(true);
    expect(mainCall.ownerAuthoritySource).toBe("session-stamp");

    const afterMain = loadSessionStore(mocks.storePath, "test:session-key-canonicalization");
    expect(afterMain["agent:general:main"]?.ownerAuthority).toBe(true);
  });
});
