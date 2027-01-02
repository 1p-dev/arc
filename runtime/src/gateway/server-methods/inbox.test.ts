import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "./types.js";

/**
 * Player One to the harness, end to end in-process (private-repo/1p/plans/easy-mcp/PLAN.md).
 *
 * An agent sends with the real outbound pipeline (`runMessageAction`, the
 * `message` tool's own core) through the real `mcp` channel extension, whose
 * send delivers nothing, so the real delivery mirror writes the row into the
 * sending agent's chat with the harness. The harness reads its inbox through
 * the real `inbox.read`, and answers with the real `chat_send` tool, run as a
 * real harness key through `dispatchGatewayMethodAs`, the attributed-peer door
 * and the REAL session-input queue into the real `agent` method. Only the run
 * itself (`agentCommandFromIngress`) is doubled, and the double writes what a
 * run writes: the harness's message as a user row carrying the provenance the
 * turn was given, and the agent's reply.
 */

const doubles = vi.hoisted(() => ({
  agentCommand: vi.fn(),
}));

vi.mock("../../commands/agent.js", () => ({
  agentCommand: doubles.agentCommand,
  agentCommandFromIngress: doubles.agentCommand,
}));

const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { createGatewaySessionInputDeliveryService } = await import("../../agents/session-input/gateway.js");
const { createSessionInputQueueStore } = await import("../../agents/session-input/store.js");
const { closeChatCatalogDbForTests, recordExternalUserActivity, setChatCatalogDbPathForTests } =
  await import("../../chat-catalog/store.js");
const { loadConfig } = await import("../../config/config.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../../config/sessions/sessions-db.js");
const { resolveAndPersistSessionFile } = await import("../../config/sessions/session-file.js");
const { ensureSessionTranscriptHeader } = await import("../../config/sessions/transcript.js");
const { getPlayerOneDb } = await import("../../player-one-db/database.js");
const { closeOrchestrationDb } = await import("../../player-one-db/orchestration-store.js");
const { addChannel, createContact } = await import("../../flowdown/runtime/contacts.js");
const { runMessageAction } = await import("../../infra/outbound/message-action-runner.js");
const { buildApiKeyCaller } = await import("../../mcp-server/caller.js");
const { runMcpTool } = await import("../../mcp-server/tool-runner.js");
const { MCP_TOOLS } = await import("../../mcp-server/tools/index.js");
const { setActivePluginRegistry } = await import("../../plugins/runtime.js");
const { indexTranscriptMessage } = await import("../../sessions/session-index-message.js");
const { SessionManager } = await import("@earendil-works/pi-coding-agent/core/session-manager");
const { createTestRegistry } = await import("../../test-utils/channel-plugins.js");
const { mcpChannelPlugin } = await import("../../../extensions/mcp/src/channel.js");
const { createApiKey } = await import("../api-keys-store.js");
const { dispatchGatewayMethodAs, runGatewaySubagentFromSessionInput, setFallbackGatewayContext } =
  await import("../server-plugins.js");
const { createGatewayBoundSessionInputRuntime } = await import("../session-input-runtime.js");
const { ensureSessionInputTarget } = await import("../session-input-target.js");
const { loadSessionEntry } = await import("../session-utils.js");
const { readChatHistoryPage } = await import("./chat-history-page.js");
const { INBOX_READ_LIMITS, inboxHandlers, readHarnessInbox } = await import("./inbox.js");

type Caller = NonNullable<ReturnType<typeof buildApiKeyCaller>>;

let env: ReturnType<typeof createA2aTestEnvironment>;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService> | undefined;

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    broadcastToConnIds: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    removeChatRun: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as GatewayRequestContext;
}

/** A harness key as the API keys page makes one: its contact, then the key that speaks as it. */
function harnessCaller(name = "Claude Code (laptop)"): Caller {
  const contact = createContact({ displayName: name, kind: "external", isAgent: true });
  const record = createApiKey({ name, scopes: ["mcp.read", "mcp.chat"], contactId: contact.id }).record;
  addChannel({ contactId: contact.id, channel: "mcp", address: record.id, verified: true, verifiedBy: "operator" });
  const caller = buildApiKeyCaller(record, MCP_TOOLS);
  if (!caller) {
    throw new Error("the key is not a harness key");
  }
  return caller;
}

function tool(name: string) {
  const found = MCP_TOOLS.find((candidate) => candidate.name === name);
  if (!found) {
    throw new Error(`${name} is not registered`);
  }
  return found;
}

function channelChat(agentId: string, caller: Caller): string {
  return `agent:${agentId}:mcp:default:direct:${caller.keyId.toLowerCase()}`;
}

/** The `message` tool's core, as an agent calls it: channel mcp, the harness's key id as the target. */
async function agentMessagesHarness(agentId: string, caller: Caller, message: string): Promise<void> {
  await runMessageAction({
    cfg: loadConfig(),
    action: "send",
    params: { channel: "mcp", target: caller.keyId, message },
    agentId,
  });
}

/**
 * Rows as a run writes them: one session manager for the turn (a fresh
 * transcript holds a user row back until the reply arrives), then each row
 * into the catalogue, as the run's write hook does.
 */
async function appendRows(sessionKey: string, messages: Array<Record<string, unknown>>): Promise<void> {
  const { storePath, entry } = loadSessionEntry(sessionKey);
  if (!entry?.sessionId) {
    throw new Error(`no chat ${sessionKey}`);
  }
  const agentId = sessionKey.split(":")[1] ?? "main";
  const { sessionFile } = await resolveAndPersistSessionFile({
    sessionId: entry.sessionId,
    sessionKey,
    sessionStore: { [sessionKey]: entry },
    storePath,
    sessionEntry: entry,
    agentId,
    sessionsDir: path.dirname(storePath),
  });
  await ensureSessionTranscriptHeader({ sessionFile, sessionId: entry.sessionId });
  const manager = SessionManager.open(sessionFile);
  for (const message of messages) {
    const row = { ...message, timestamp: Date.now() };
    manager.appendMessage(row as never);
    indexTranscriptMessage({ sessionKey, agentId, message: row, logger: { warn: vi.fn() }, source: "test" });
  }
}

function reply(text: string): Record<string, unknown> {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "test",
    model: "test",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    stopReason: "stop",
  };
}

function harnessRow(caller: Caller, text: string): Record<string, unknown> {
  return {
    role: "user",
    content: text,
    provenance: {
      kind: "remote_peer",
      sourceChannel: "mcp",
      remoteAuthor: { kind: "agent", displayName: caller.displayName, peerId: `mcp:${caller.keyId}` },
    },
  };
}

/** An inbox read at this moment, with every row written so far old enough to show. */
function readInbox(caller: Caller, after?: string, bounds: { limit?: number; maxBytes?: number } = {}) {
  const result = readHarnessInbox({
    keyId: caller.keyId,
    ...(after === undefined ? {} : { after }),
    ...bounds,
    now: Date.now() + INBOX_READ_LIMITS.settleMs,
  });
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.payload;
}

/** A write after a read lands in a later millisecond than the read's horizon. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/**
 * The queue has handed every turn to the run, and every run has finished
 * writing: the queue lets go of a turn once it is dispatched, before the run
 * behind it completes.
 */
async function settle(): Promise<void> {
  await service?.drainNow();
  await service?.waitForIdle();
  await Promise.all(doubles.agentCommand.mock.results.map((result) => result.value));
}

beforeEach(async () => {
  env = createA2aTestEnvironment("mcp-inbox-");
  env.writeAgentsConfig([{ id: "main", default: true }, { id: "ops" }, { id: "research" }]);
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
  setActivePluginRegistry(createTestRegistry([{ pluginId: "mcp", plugin: mcpChannelPlugin, source: "test" }]));
  doubles.agentCommand.mockReset();
  // What a run writes: the turn's message as a user row with the provenance
  // the turn was given, then the agent's reply.
  doubles.agentCommand.mockImplementation(
    async (run: { sessionKey: string; message: string; inputProvenance?: unknown }) => {
      await appendRows(run.sessionKey, [
        { role: "user", content: run.message, provenance: run.inputProvenance },
        reply("Thanks. I will rerun the pipeline."),
      ]);
      return { payloads: [] };
    },
  );
  setFallbackGatewayContext(createContext());
  const started = createGatewaySessionInputDeliveryService({
    store: createSessionInputQueueStore(getPlayerOneDb()),
    logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority: runGatewaySubagentFromSessionInput,
  });
  started.start();
  service = started;
  createGatewayBoundSessionInputRuntime(started);
});

afterEach(() => {
  vi.useRealTimers();
  service?.stop();
  service = undefined;
  setActivePluginRegistry(createTestRegistry());
  closeOrchestrationDb();
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
});

describe("an agent's message to a harness", () => {
  it("lands as the agent's row in its own chat with the key, and the default agent does not take it over", async () => {
    const caller = harnessCaller();

    await agentMessagesHarness("ops", caller, "CI is red on main; please fix the build.");

    const page = readChatHistoryPage({ sessionKey: channelChat("ops", caller) });
    expect(page.ok).toBe(true);
    const messages = page.ok ? (page.payload.messages as Array<{ role?: string; content?: unknown }>) : [];
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "CI is red on main; please fix the build." }],
    });
    expect(loadSessionEntry(channelChat("main", caller)).entry).toBeUndefined();
  });
});

describe("inbox.read", () => {
  it("returns the agent's message, and never the harness's own rows", async () => {
    const caller = harnessCaller();
    await agentMessagesHarness("ops", caller, "CI is red on main; please fix the build.");

    const first = readInbox(caller);
    expect(first.rows).toEqual([
      expect.objectContaining({
        chat: channelChat("ops", caller),
        agent: "ops",
        speaker: "Agent",
        text: "CI is red on main; please fix the build.",
      }),
    ]);

    await tick();
    await appendRows(channelChat("ops", caller), [harnessRow(caller, "On it.")]);
    await agentMessagesHarness("ops", caller, "Also the lint lane.");

    const second = readInbox(caller, first.cursor);
    expect(second.rows.map((row) => row.text)).toEqual(["Also the lint lane."]);
  });

  it("answers what is waiting without a cursor: only what came after the harness last spoke", async () => {
    const caller = harnessCaller();
    await agentMessagesHarness("ops", caller, "First job.");
    await appendRows(channelChat("ops", caller), [harnessRow(caller, "Done.")]);
    await agentMessagesHarness("ops", caller, "Second job.");

    expect(readInbox(caller).rows.map((row) => row.text)).toEqual(["Second job."]);
  });

  it("tells the harness a run it started was refused, and keeps the runtime's other notices out", async () => {
    const caller = harnessCaller();
    await agentMessagesHarness("ops", caller, "Starting the job.");
    await appendRows(channelChat("ops", caller), [harnessRow(caller, "Reload the extension.")]);
    const entry = (type: string, text: string) => ({
      role: "user",
      content: text,
      provenance: { kind: "internal_system" },
      playerOneSystem: { type, severity: "warn" },
    });
    await appendRows(channelChat("ops", caller), [
      entry("rate-limit", "[system] ⚠️ ChatGPT usage limit reached. Wait for ChatGPT to reset at 10:00 UTC."),
      entry("mode-change", "[system] a mode was switched on"),
    ]);

    const rows = readInbox(caller).rows;
    expect(rows.map((row) => [row.speaker, row.text])).toEqual([
      ["System:rate-limit", expect.stringContaining("ChatGPT usage limit reached")],
    ]);
  });

  it("advances its cursor so nothing repeats, and a row shows only once it has settled", async () => {
    const caller = harnessCaller();
    await agentMessagesHarness("ops", caller, "one");
    await agentMessagesHarness("research", caller, "two");

    const first = readInbox(caller);
    expect(first.rows.map((row) => [row.agent, row.text])).toEqual([
      ["ops", "one"],
      ["research", "two"],
    ]);
    expect(readInbox(caller, first.cursor).rows).toEqual([]);

    await tick();
    await agentMessagesHarness("ops", caller, "three");
    // Written this instant: younger than the settle window, so not yet.
    const early = readHarnessInbox({ keyId: caller.keyId, after: first.cursor, now: Date.now() });
    expect(early.ok && early.payload.rows).toEqual([]);
    const late = readInbox(caller, early.ok ? early.payload.cursor : first.cursor);
    expect(late.rows.map((row) => row.text)).toEqual(["three"]);
    expect(readInbox(caller, late.cursor).rows).toEqual([]);
  });

  it("is bounded by rows and bytes, and pages the rest out in order with nothing lost or repeated", async () => {
    const caller = harnessCaller();
    for (let index = 1; index <= 7; index += 1) {
      await agentMessagesHarness("ops", caller, `job ${index}`);
    }

    const opening = readInbox(caller, "0", { limit: 1 });
    expect(opening.more).toBe(true);
    const seen = opening.rows.map((row) => row.text);
    let cursor = opening.cursor;
    for (let reads = 0; reads < 5; reads += 1) {
      const page = readInbox(caller, cursor, { limit: 3 });
      seen.push(...page.rows.map((row) => row.text));
      cursor = page.cursor;
      if (!page.more) {
        break;
      }
    }
    expect(seen).toEqual(["job 1", "job 2", "job 3", "job 4", "job 5", "job 6", "job 7"]);

    // A byte cap below one row still returns that row, and says more is ready.
    const tight = readInbox(caller, "0", { maxBytes: 1 });
    expect(tight.rows).toHaveLength(1);
    expect(tight.more).toBe(true);
    // Asking past the ceiling gets the ceiling.
    expect(readInbox(caller, "0", { limit: 10_000 }).rows).toHaveLength(7);
  });

  it("keeps a key hidden from the connected program", async () => {
    const caller = harnessCaller();
    const key = ["sk", "fixture0006abcdef"].join("-");
    await agentMessagesHarness("ops", caller, `The vendor key is ${key}.`);

    const [row] = readInbox(caller).rows;
    expect(row.text).toContain("The vendor key is ");
    expect(row.text).not.toContain(key);
  });

  it("clips a long message and says it did", async () => {
    const caller = harnessCaller();
    await agentMessagesHarness("ops", caller, "y".repeat(INBOX_READ_LIMITS.textChars * 2));

    const [row] = readInbox(caller).rows;
    expect(row.text.length).toBeLessThan(INBOX_READ_LIMITS.textChars * 2);
    expect(row.text).toContain("truncated");
  });

  it("does not show one harness another harness's messages", async () => {
    const laptop = harnessCaller("Claude Code (laptop)");
    const desktop = harnessCaller("Codex (desktop)");
    await agentMessagesHarness("ops", laptop, "for the laptop");

    expect(readInbox(desktop).rows).toEqual([]);
    expect(readInbox(laptop).rows.map((row) => row.text)).toEqual(["for the laptop"]);
  });

  it("refuses a cursor it did not make", () => {
    const caller = harnessCaller();
    expect(readHarnessInbox({ keyId: caller.keyId, after: "yesterday" })).toMatchObject({ ok: false });
  });
});

describe("which chats are addressed to the harness", () => {
  it("includes a chat it started with chat_start, and leaves out its own first message there", async () => {
    const caller = harnessCaller();

    const started = await runMcpTool({
      tool: tool("chat_start"),
      caller,
      args: { agent: "research", message: "What did we decide about pricing?" },
      dispatch: dispatchGatewayMethodAs,
    });
    await settle();
    expect(started.isError, JSON.stringify(started)).toBeUndefined();
    const chat = (started.structuredContent as { chat: string }).chat;
    expect(loadSessionEntry(chat).entry?.startedBy).toBe(`mcp:${caller.keyId}`);

    const rows = readInbox(caller).rows;
    expect(rows).toEqual([
      expect.objectContaining({
        chat,
        agent: "research",
        speaker: "Agent",
        text: "Thanks. I will rerun the pipeline.",
      }),
    ]);
  });

  it("leaves out a chat it only posted into, however busy that chat gets", async () => {
    const caller = harnessCaller();
    const chat = "agent:research:aa:operator-chat";
    await recordExternalUserActivity({ sessionKey: chat, agentId: "research" });
    await ensureSessionInputTarget({ sessionKey: chat });

    const sent = await runMcpTool({
      tool: tool("chat_send"),
      caller,
      args: { chat, message: "The build is green.", id: "posted-1" },
      dispatch: dispatchGatewayMethodAs,
    });
    await settle();
    expect(sent.isError, JSON.stringify(sent)).toBeUndefined();
    await appendRows(chat, [reply("Noted, and more for the operator.")]);

    expect(loadSessionEntry(chat).entry?.startedBy).toBeUndefined();
    expect(readInbox(caller).rows.filter((row) => row.chat === chat)).toEqual([]);
  });
});

describe("the round trip", () => {
  it("the harness reads the message with inbox, answers with chat_send, and the agent that asked hears the harness", async () => {
    // The RPC reads at the real clock, so the clock is moved past each row's
    // settle window rather than waited out.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
    const caller = harnessCaller();
    await agentMessagesHarness("ops", caller, "CI is red on main; please fix the build.");

    later(INBOX_READ_LIMITS.settleMs + 1);
    const inbox = await runMcpTool({ tool: tool("inbox"), caller, args: {}, dispatch: dispatchGatewayMethodAs });
    expect(inbox.isError, JSON.stringify(inbox)).toBeUndefined();
    const read = inbox.structuredContent as { messages: Array<{ chat: string; text: string }>; cursor: string };
    expect(read.messages.map((message) => message.text)).toEqual(["CI is red on main; please fix the build."]);

    later(10);
    const answer = await runMcpTool({
      tool: tool("chat_send"),
      caller,
      args: {
        chat: read.messages[0].chat,
        message: "Fixed in the last commit; the pipeline is green.",
        id: "answer-1",
      },
      dispatch: dispatchGatewayMethodAs,
    });
    await settle();
    expect(answer.isError, JSON.stringify(answer)).toBeUndefined();

    // The agent that asked took the turn, in its own chat, as the harness speaking.
    expect(doubles.agentCommand).toHaveBeenCalledTimes(1);
    expect(doubles.agentCommand.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: channelChat("ops", caller),
      senderIsOwner: false,
      inputProvenance: {
        kind: "remote_peer",
        sourceChannel: "mcp",
        remoteAuthor: { displayName: "Claude Code (laptop)", peerId: `mcp:${caller.keyId}` },
      },
    });

    // In that chat the answer reads as the harness, not as the operator.
    const history = await runMcpTool({
      tool: tool("chat_read"),
      caller,
      args: { chat: channelChat("ops", caller) },
      dispatch: dispatchGatewayMethodAs,
    });
    const speakers = (history.structuredContent as { messages: Array<{ speaker: string; text: string }> }).messages;
    expect(speakers.map((message) => message.speaker)).toEqual([
      "Agent",
      'agent "Claude Code (laptop)" via MCP, not the operator',
      "Agent",
    ]);
    expect(speakers[1].text).toContain("Fixed in the last commit; the pipeline is green.");

    // And the harness's inbox has the agent's reply, not its own answer.
    later(INBOX_READ_LIMITS.settleMs + 1);
    const next = await runMcpTool({
      tool: tool("inbox"),
      caller,
      args: { after: read.cursor },
      dispatch: dispatchGatewayMethodAs,
    });
    const after = next.structuredContent as { messages: Array<{ text: string; speaker: string }> };
    expect(after.messages.map((message) => [message.speaker, message.text])).toEqual([
      ["Agent", "Thanks. I will rerun the pipeline."],
    ]);
  });
});

describe("who may read an inbox", () => {
  it("refuses a connection that is not a harness key", async () => {
    const respond = vi.fn();
    await inboxHandlers["inbox.read"]({
      req: { type: "req", id: "1", method: "inbox.read" },
      params: {},
      respond,
      client: null,
      context: createContext(),
      isWebchatConnect: () => false,
    } as unknown as Parameters<(typeof inboxHandlers)["inbox.read"]>[0]);

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("not a harness key") }),
    );
  });

  it("takes the harness from its key: a key without mcp.read cannot reach it", async () => {
    const contact = createContact({ displayName: "Notifier", kind: "external", isAgent: true });
    const record = createApiKey({ name: "Notifier", scopes: ["mcp.notify"], contactId: contact.id }).record;
    const notifier = buildApiKeyCaller(record, MCP_TOOLS);
    if (!notifier) {
      throw new Error("the key is not a harness key");
    }

    await expect(dispatchGatewayMethodAs("inbox.read", {}, notifier)).rejects.toThrow(/not permitted for this API key/);
  });
});
