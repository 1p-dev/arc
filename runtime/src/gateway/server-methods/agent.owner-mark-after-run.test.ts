import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * Whether a finished run marks its chat as the owner's, read off the stored row.
 *
 * One rule (`shouldStampSessionOwnerAuthority`): only a turn that came from the
 * operator's own connection marks a chat. A turn that is the owner's for itself
 * alone, a harness acting under its key's owner switch or the owner's own
 * message in a chat another instance opened, leaves the chat as it was.
 *
 * The `agent` method, the owner-authority resolver, the agent command, the
 * session store, the key store and the conversation store are all the real
 * ones. Only the model run is doubled, so each case reads what the whole path
 * wrote.
 */

const embeddedRun = vi.hoisted(() => vi.fn());

vi.mock("../../agents/pi-embedded.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/pi-embedded.js")>()),
  runEmbeddedPiAgent: embeddedRun,
}));

vi.mock("../../agents/model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/model-catalog.js")>()),
  loadModelCatalog: vi.fn(async () => []),
}));

const { agentHandlers } = await import("./agent.js");
const { agentCommand, agentCommandFromIngress } = await import("../../commands/agent.js");
const { createA2aTestEnvironment, createA2aTestKeys } = await import("../../a2a/a2a.test-helpers.js");
const { ensureSelfA2aPeer } = await import("../../a2a/service.js");
const { createA2aGrant } = await import("../../a2a/store/grants.js");
const { openA2aContext } = await import("../../a2a/store/contexts.js");
const { A2A_LOCAL_ONLY_RETURN_ROUTE } = await import("../../a2a/conversation/return-route.js");
const { upsertA2aPeer } = await import("../../a2a/store/peers.js");
const { upsertA2aPublishedAgent } = await import("../../a2a/store/publications.js");
const { stampHelperOwnerAuthority } = await import("../../agents/helper-owner-authority.js");
const { resetModelFallbackFixture, seedConnectedRoutingDefaultChain } =
  await import("../../agents/test-helpers/model-fallback-config-fixture.js");
const { clearConfigCache, clearRuntimeConfigSnapshot } = await import("../../config/config.js");
const { clearSessionStoreCacheForTest, mutateSessionStoreEntry } = await import("../../config/sessions.js");
const { createApiKey } = await import("../api-keys-store.js");
const { loadSessionEntry } = await import("../session-utils.js");

type AgentRun = Parameters<(typeof import("../../agents/pi-embedded.js"))["runEmbeddedPiAgent"]>[0];

const CHAT = "agent:general:aa:owner-mark";
const HELPER = "agent:general:subagent:owner-mark-helper";
/** A chat another instance opened, by its key's shape. */
const HOSTED_CHAT = "agent:general:a2a:0123456789abcdef";

/** The client the durable queue dispatches a row on (`gateway/server-plugins.ts`). */
const QUEUE_DISPATCH = { internal: { allowRemoteAuthorAttribution: true } };
const OPERATOR_CONNECTION = { connect: { role: "operator", scopes: ["operator.admin"] } };
/** The runtime's own re-entry into a chat: a job callback, a helper's turn. */
const PLATFORM_CONNECTION = { connect: { role: "operator", scopes: ["operator.write"] } };

let env: ReturnType<typeof createA2aTestEnvironment>;
let previousHome: string | undefined;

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
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

/** Runs one turn through the `agent` method and waits for the run to finish and be written. */
async function takeTurn(
  sessionKey: string,
  client: Record<string, unknown>,
  params: Record<string, unknown> = {},
): Promise<AgentRun> {
  const id = `turn-${Math.random()}`;
  const respond = vi.fn();
  await agentHandlers.agent({
    params: { message: "please check the build", idempotencyKey: id, sessionKey, ...params } as never,
    respond: respond as never,
    req: { type: "req", id, method: "agent" },
    client: client as never,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  // Accepted, then the finished run's own answer.
  await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(2), { timeout: 20_000, interval: 20 });
  expect(respond.mock.calls[1]?.[1]).toMatchObject({ status: "ok", summary: "completed" });
  expect(embeddedRun).toHaveBeenCalled();
  return embeddedRun.mock.calls.at(-1)?.[0] as AgentRun;
}

async function seedChat(sessionKey: string, fields: Partial<SessionEntry> = {}): Promise<void> {
  await mutateSessionStoreEntry({
    storePath: loadSessionEntry(sessionKey).storePath,
    sessionKey,
    mutate: () => ({ sessionId: `session-${sessionKey.split(":").at(-1)}`, updatedAt: Date.now(), ...fields }),
  });
  expect(loadSessionEntry(sessionKey).entry).toBeDefined();
}

function storedMark(sessionKey: string): boolean | undefined {
  const entry = loadSessionEntry(sessionKey).entry;
  // The write after the run landed on this row; without it "no mark" would say nothing.
  expect(entry?.abortedLastRun).toBe(false);
  return entry?.ownerAuthority;
}

/** A message from a harness on a key with the owner switch, as the harness door writes it. */
function harnessMessage(): Record<string, unknown> {
  const key = createApiKey({
    name: "Claude Code (laptop)",
    scopes: ["mcp.chat", "mcp.owner"],
    contactId: "contact_laptop",
  }).record;
  return {
    inputProvenance: {
      kind: "remote_peer",
      sourceChannel: "mcp",
      sourceTool: "player-one-mcp",
      remoteAuthor: { kind: "agent", displayName: key.name, peerId: `mcp:${key.id}` },
    },
  };
}

async function openHostedChat(): Promise<void> {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: "general" });
  const grant = await createA2aGrant({
    direction: "export",
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  await openA2aContext({
    grantId: grant.grantId,
    role: "server",
    peerContextId: "peer-context-1",
    localSessionKey: HOSTED_CHAT,
    localAgentId: "general",
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
}

beforeEach(() => {
  embeddedRun.mockReset();
  embeddedRun.mockResolvedValue({
    payloads: [{ text: "done" }],
    meta: {
      durationMs: 5,
      aborted: false,
      agentMeta: { sessionId: "s", provider: "anthropic", model: "claude-test-opus-d" },
    },
  });
  env = createA2aTestEnvironment("owner-mark-after-run-");
  previousHome = process.env.HOME;
  process.env.HOME = env.directory;
  fs.writeFileSync(
    path.join(env.directory, "1p.json"),
    `${JSON.stringify({
      agents: {
        defaults: { workspace: path.join(env.directory, "workspace"), skipBootstrap: true },
        list: [{ id: "general", default: true }],
      },
      session: { mainKey: "main" },
    })}\n`,
  );
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearSessionStoreCacheForTest();
  seedConnectedRoutingDefaultChain(["anthropic/claude-test-opus-d"]);
});

afterEach(() => {
  resetModelFallbackFixture();
  clearSessionStoreCacheForTest();
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  if (previousHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = previousHome;
  }
  env.dispose();
});

describe("a finished run marks its chat as the owner's", () => {
  it("when the operator wrote on their own connection", async () => {
    await seedChat(CHAT);

    const run = await takeTurn(CHAT, OPERATOR_CONNECTION);

    expect(run).toMatchObject({ senderIsOwner: true, ownerAuthoritySource: "connection" });
    expect(storedMark(CHAT)).toBe(true);
  });

  it("never for a harness acting under its key's owner switch", async () => {
    await seedChat(CHAT);

    const run = await takeTurn(CHAT, QUEUE_DISPATCH, harnessMessage());

    // The turn itself is still the owner's; the chat is not marked by it.
    expect(run).toMatchObject({ senderIsOwner: true, ownerAuthoritySource: "delegated" });
    expect(storedMark(CHAT)).toBeUndefined();
  });

  it("never for the owner's message in a chat another instance opened", async () => {
    await openHostedChat();
    await seedChat(HOSTED_CHAT);

    const run = await takeTurn(
      HOSTED_CHAT,
      { internal: { allowRemoteAuthorAttribution: true, ownerTurnAuthority: true } },
      { inputProvenance: { kind: "external_user", sourceChannel: "webchat", localAuthor: { kind: "owner" } } },
    );

    expect(run).toMatchObject({ senderIsOwner: true, ownerAuthoritySource: "owner-turn" });
    expect(storedMark(HOSTED_CHAT)).toBeUndefined();
  });

  it("never for the platform's own turn in an unmarked chat", async () => {
    await seedChat(CHAT);

    const run = await takeTurn(CHAT, PLATFORM_CONNECTION);

    expect(run).toMatchObject({ senderIsOwner: false, ownerAuthoritySource: "none" });
    expect(storedMark(CHAT)).toBeUndefined();
  });
});

describe("a chat already marked as the owner's keeps its mark", () => {
  it("after the platform's own turn, which is the owner's by that mark", async () => {
    await seedChat(CHAT, { ownerAuthority: true });

    const run = await takeTurn(CHAT, PLATFORM_CONNECTION);

    expect(run).toMatchObject({ senderIsOwner: true, ownerAuthoritySource: "session-stamp" });
    expect(storedMark(CHAT)).toBe(true);
  });

  it("without lending the mark to a write-only device connection", async () => {
    await seedChat(CHAT, { ownerAuthority: true });

    const run = await takeTurn(
      CHAT,
      {
        connect: {
          role: "operator",
          scopes: ["operator.read", "operator.write"],
          client: { id: "player-one-control-ui", mode: "webchat", version: "1", platform: "web" },
        },
      },
      { extraSystemPrompt: "caller note" },
    );

    expect(run).toMatchObject({ senderIsOwner: false, ownerAuthoritySource: "none" });
    expect(run.inputProvenance).toMatchObject({ kind: "external_user", sourceChannel: "webchat", origin: "api" });
    expect(run.extraSystemPrompt ?? "").not.toContain("caller note");
    expect(storedMark(CHAT)).toBe(true);
  });

  it("stamps messageOrigin=api and drops extraSystemPrompt when a write-only device starts a new session", async () => {
    const freshKey = "agent:general:aa:write-only-fresh";
    const run = await takeTurn(
      freshKey,
      {
        connect: {
          role: "operator",
          scopes: ["operator.read", "operator.write"],
          client: { id: "player-one-control-ui", mode: "webchat", version: "1", platform: "web" },
        },
      },
      { extraSystemPrompt: "caller note" },
    );

    expect(run).toMatchObject({ senderIsOwner: false, ownerAuthoritySource: "none" });
    expect(run.extraSystemPrompt ?? "").not.toContain("caller note");
    expect(loadSessionEntry(freshKey).entry?.messageOrigin).toBe("api");
    expect(storedMark(freshKey)).toBeUndefined();
  });

  it("after a harness's turn", async () => {
    await seedChat(CHAT, { ownerAuthority: true });

    await takeTurn(CHAT, QUEUE_DISPATCH, harnessMessage());

    expect(storedMark(CHAT)).toBe(true);
  });
});

describe("a stored mark in a chat where other people write", () => {
  const GROUP = "agent:general:telegram:group:-100200";
  const CONTACT = "agent:general:telegram:default:direct:999";
  /** The runtime's own dispatch of an agent's message or a notice, which carries the origin the runtime gave it. */
  const RUNTIME_DISPATCH = {
    connect: { role: "operator", scopes: ["operator.write"] },
    internal: { allowMessageOrigin: true, allowInternalSystemEntry: true },
  };
  /** The queue's dispatch of a message the operator's own connection queued (`isOperatorQueuedMessage`). */
  const OWNERS_QUEUED_MESSAGE = {
    connect: { role: "operator", scopes: ["operator.write"] },
    internal: { allowRemoteAuthorAttribution: true, allowMessageOrigin: true, operatorQueuedMessage: true },
  };
  const AGENTS_MESSAGE = {
    inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:general:main", origin: "operator" },
  };
  const NOTICE = {
    inputProvenance: { kind: "internal_system", sourceTool: "job-completion", origin: "operator" },
    inputSystemEntry: { type: "job-completion", text: "The job finished.", idempotencyKey: "notice-1" },
  };
  const CHATS: Array<[string, string, Partial<SessionEntry>]> = [
    ["a group", GROUP, { chatType: "group" }],
    ["a contact's direct chat", CONTACT, { chatType: "direct" }],
  ];

  describe.each(CHATS)("%s", (_name, sessionKey, fields) => {
    it.each([
      ["an agent's message", AGENTS_MESSAGE],
      ["a notice", NOTICE],
    ])("does not decide a turn started by %s, and stays on the row", async (_starter, params) => {
      await seedChat(sessionKey, { ownerAuthority: true, ...fields });

      const run = await takeTurn(sessionKey, RUNTIME_DISPATCH, params);

      expect(run).toMatchObject({ senderIsOwner: false, ownerAuthoritySource: "none" });
      expect(storedMark(sessionKey)).toBe(true);
    });

    it("leaves the owner's own message there the owner's, by his connection", async () => {
      await seedChat(sessionKey, { ownerAuthority: true, ...fields });

      const run = await takeTurn(sessionKey, OPERATOR_CONNECTION);

      expect(run).toMatchObject({ senderIsOwner: true, ownerAuthoritySource: "connection" });
    });

    it("leaves the owner's own message the owner's when it waited in the queue", async () => {
      await seedChat(sessionKey, { ownerAuthority: true, ...fields });

      const run = await takeTurn(sessionKey, OWNERS_QUEUED_MESSAGE);

      expect(run).toMatchObject({ senderIsOwner: true, ownerAuthoritySource: "session-stamp" });
    });

    it("is not set by the owner's queued message where there is none", async () => {
      await seedChat(sessionKey, fields);

      const run = await takeTurn(sessionKey, OWNERS_QUEUED_MESSAGE);

      expect(run).toMatchObject({ senderIsOwner: false, ownerAuthoritySource: "none" });
      expect(storedMark(sessionKey)).toBeUndefined();
    });
  });

  it.each([
    ["an agent's message", AGENTS_MESSAGE],
    ["a notice", NOTICE],
  ])("still decides a turn started by %s in the owner's own chat", async (_starter, params) => {
    await seedChat(CHAT, { ownerAuthority: true });

    const run = await takeTurn(CHAT, RUNTIME_DISPATCH, params);

    expect(run).toMatchObject({ senderIsOwner: true, ownerAuthoritySource: "session-stamp" });
  });
});

describe("a helper", () => {
  it("started by the operator's own turn is marked, and stays marked after its own turn", async () => {
    await seedChat(CHAT);
    await seedChat(HELPER, { spawnedBy: CHAT });
    const starter = await takeTurn(CHAT, OPERATOR_CONNECTION);

    // What `sessions_spawn` hands on: the starting run's own facts.
    await stampHelperOwnerAuthority({
      helperSessionKey: HELPER,
      starter: {
        senderIsOwner: starter.senderIsOwner,
        ownerAuthoritySource: starter.ownerAuthoritySource,
        origin: { origin: "operator", passedOn: false },
      },
    });
    const helperRun = await takeTurn(HELPER, PLATFORM_CONNECTION);

    expect(helperRun).toMatchObject({ senderIsOwner: true, ownerAuthoritySource: "session-stamp" });
    expect(storedMark(HELPER)).toBe(true);
  });

  it("started by a harness's turn is not marked, nor is it after its own turn", async () => {
    await seedChat(CHAT);
    await seedChat(HELPER, { spawnedBy: CHAT });
    const starter = await takeTurn(CHAT, QUEUE_DISPATCH, harnessMessage());

    await stampHelperOwnerAuthority({
      helperSessionKey: HELPER,
      starter: {
        senderIsOwner: starter.senderIsOwner,
        ownerAuthoritySource: starter.ownerAuthoritySource,
        origin: { origin: "operator", passedOn: false },
      },
    });
    const helperRun = await takeTurn(HELPER, PLATFORM_CONNECTION);

    expect(helperRun).toMatchObject({ senderIsOwner: false, ownerAuthoritySource: "none" });
    expect(storedMark(HELPER)).toBeUndefined();
  });
});

/**
 * Callers that judge the sender on their own connection and name no source: the
 * HTTP API on the installation's own credential, a phone call after the spoken
 * PIN and the owner in a Discord voice channel (all `agentCommandFromIngress`),
 * and the local CLI and the startup run (`agentCommand`).
 */
describe("a caller that judged its own sender", () => {
  const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };

  it("marks the chat when it says the sender is the owner", async () => {
    await seedChat(CHAT);

    await agentCommandFromIngress(
      { message: "hello", sessionKey: CHAT, senderIsOwner: true, allowModelOverride: false },
      runtime as never,
    );

    // The run is told what it was told before: the verdict, and no source.
    const run = embeddedRun.mock.calls.at(-1)?.[0] as AgentRun;
    expect(run.senderIsOwner).toBe(true);
    expect(run.ownerAuthoritySource).toBeUndefined();
    expect(storedMark(CHAT)).toBe(true);
  });

  it("does not mark the chat when it says the sender is somebody else", async () => {
    await seedChat(CHAT);

    await agentCommandFromIngress(
      { message: "hello", sessionKey: CHAT, senderIsOwner: false, allowModelOverride: false },
      runtime as never,
    );

    expect(storedMark(CHAT)).toBeUndefined();
  });

  it("marks the chat for the operator's local command, which names neither", async () => {
    await seedChat(CHAT);

    await agentCommand({ message: "hello", sessionKey: CHAT }, runtime as never);

    expect(storedMark(CHAT)).toBe(true);
  });
});
