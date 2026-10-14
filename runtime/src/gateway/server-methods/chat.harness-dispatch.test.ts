import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "./types.js";

/**
 * A harness's `chat_send`, end to end in-process, as `/mcp` runs it.
 *
 * The real tool, run by lane 1's tool runner as a real harness key with
 * `mcp.chat` (its allowlist the union of its tools' methods), dispatched
 * through `dispatchGatewayMethodAs` to the real `chat.send`, through the
 * attributed-peer door onto the REAL session-input queue, whose gateway
 * service dispatches the turn to the real `agent` method exactly as the
 * running gateway wires it (`runGatewaySubagentFromSessionInput`). The one
 * thing doubled is the run itself (`agentCommandFromIngress`), which is what
 * lets the case read what the turn was registered as; and a pi run to steer
 * into, which a unit test does not have.
 *
 * What bites is the whole chain at once: the key's allowlist admits
 * `chat.send`, the queue's nested `agent` call runs as the runtime and not as
 * the harness (whose allowlist would refuse it), the `agent` method takes the
 * harness's author from the queue's dispatch, and the turn lands as
 * `remote_peer`, named as the harness, not the owner, with its text never
 * parsed as a command.
 */

const doubles = vi.hoisted(() => ({
  agentCommand: vi.fn(),
  steerIntoActiveRun: vi.fn((): boolean => false),
}));

vi.mock("../../commands/agent.js", () => ({
  agentCommand: doubles.agentCommand,
  agentCommandFromIngress: doubles.agentCommand,
}));

vi.mock("../../agents/steering.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/steering.js")>()),
  steerIntoActiveRun: doubles.steerIntoActiveRun,
}));

const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { createGatewaySessionInputDeliveryService } = await import("../../agents/session-input/gateway.js");
const { createSessionInputQueueStore } = await import("../../agents/session-input/store.js");
const { closeChatCatalogDbForTests, recordExternalUserActivity, setChatCatalogDbPathForTests } =
  await import("../../chat-catalog/store.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../../config/sessions/sessions-db.js");
const { getPlayerOneDb } = await import("../../player-one-db/database.js");
const { closeOrchestrationDb } = await import("../../player-one-db/orchestration-store.js");
const { addChannel, createContact } = await import("../../flowdown/runtime/contacts.js");
const { buildApiKeyCaller } = await import("../../mcp-server/caller.js");
const { runMcpTool } = await import("../../mcp-server/tool-runner.js");
const { MCP_TOOLS } = await import("../../mcp-server/tools/index.js");
const { createApiKey } = await import("../api-keys-store.js");
const { dispatchGatewayMethodAs, runGatewaySubagentFromSessionInput, setFallbackGatewayContext } =
  await import("../server-plugins.js");
const { createGatewayBoundSessionInputRuntime } = await import("../session-input-runtime.js");
const { ensureSessionInputTarget } = await import("../session-input-target.js");

const CHAT = "agent:research:aa:harness-dispatch";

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

/** A harness key as the API keys page makes one: its contact first, then the key that speaks as it. */
function harnessCaller() {
  const contact = createContact({ displayName: "Claude Code (laptop)", kind: "external", isAgent: true });
  const record = createApiKey({ name: "Claude Code (laptop)", scopes: ["mcp.chat"], contactId: contact.id }).record;
  addChannel({ contactId: contact.id, channel: "mcp", address: record.id, verified: true, verifiedBy: "operator" });
  const caller = buildApiKeyCaller(record, MCP_TOOLS);
  if (!caller) {
    throw new Error("the key is not a harness key");
  }
  return caller;
}

function chatSendTool() {
  const tool = MCP_TOOLS.find((candidate) => candidate.name === "chat_send");
  if (!tool) {
    throw new Error("chat_send is not registered");
  }
  return tool;
}

async function settle(): Promise<void> {
  await service?.drainNow();
  await service?.waitForIdle();
}

beforeEach(async () => {
  env = createA2aTestEnvironment("mcp-harness-dispatch-");
  env.writeAgentsConfig([{ id: "main", default: true }, { id: "research" }]);
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
  doubles.agentCommand.mockReset();
  doubles.agentCommand.mockResolvedValue({ payloads: [] });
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
  await recordExternalUserActivity({ sessionKey: CHAT, agentId: "research" });
  await ensureSessionInputTarget({ sessionKey: CHAT });
});

afterEach(() => {
  service?.stop();
  service = undefined;
  closeOrchestrationDb();
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
});

describe("a harness's chat_send, dispatched as its key", () => {
  it("reaches the agent as a remote_peer turn named as the harness, and nothing along the way refuses it", async () => {
    const caller = harnessCaller();

    const result = await runMcpTool({
      tool: chatSendTool(),
      caller,
      args: { chat: CHAT, message: "the build is green; /reset nothing", id: "tool-call-1" },
      dispatch: dispatchGatewayMethodAs,
    });
    await settle();

    expect(result.isError, JSON.stringify(result)).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ chat: CHAT, status: "started" });
    expect(doubles.agentCommand).toHaveBeenCalledTimes(1);
    const run = doubles.agentCommand.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(run).toMatchObject({
      sessionKey: CHAT,
      senderIsOwner: false,
      ownerAuthoritySource: "none",
      parseInlineDirectives: false,
      inputProvenance: {
        kind: "remote_peer",
        sourceChannel: "mcp",
        sourceTool: "player-one-mcp",
        remoteAuthor: { kind: "agent", displayName: "Claude Code (laptop)", peerId: `mcp:${caller.keyId}` },
      },
    });
    expect(String(run.message)).toContain("the build is green; /reset nothing");
  });

  it("keeps a key without mcp.chat off chat.send, before anything is queued", async () => {
    const contact = createContact({ displayName: "Reader", kind: "external", isAgent: true });
    const record = createApiKey({ name: "Reader", scopes: ["mcp.read"], contactId: contact.id }).record;
    const reader = buildApiKeyCaller(record, MCP_TOOLS);
    if (!reader) {
      throw new Error("the key is not a harness key");
    }

    await expect(
      dispatchGatewayMethodAs("chat.send", { sessionKey: CHAT, message: "hello", idempotencyKey: "x" }, reader),
    ).rejects.toThrow(/not permitted for this API key/);
    await settle();

    expect(doubles.agentCommand).not.toHaveBeenCalled();
  });
});
