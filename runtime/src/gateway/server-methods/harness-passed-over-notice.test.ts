import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A person's new chat whose routing rule names a harness its pool does not allow runs on Arc, and says so in its first
 * line. Real here: the `agent` and `chat.send` methods, routing, the session store and the transcript. Doubled: the run.
 */

const state = vi.hoisted(() => ({ agentCommand: vi.fn(), dispatchInbound: vi.fn() }));

vi.mock("../../commands/agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/agent.js")>()),
  agentCommand: state.agentCommand,
  agentCommandFromIngress: state.agentCommand,
}));
vi.mock("../../auto-reply/dispatch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/dispatch.js")>()),
  dispatchInboundMessage: state.dispatchInbound,
}));

import { invalidateAgentLocalResourcePrincipalCache } from "../../agents/policy/local-resource-principal.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import { __clearAllowlistCache } from "../../agents/tools/policy/allowlist.js";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../../chat-catalog/store.js";
import { clearConfigCache } from "../../config/config.js";
import { resolveSessionFilePath } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { ensureAppendableSession } from "../../sessions/chat-append-session.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../method-scopes.js";
import { loadSessionEntry } from "../session-utils.js";
import { agentHandlers } from "./agent.js";
import { chatHandlers } from "./chat.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

const CHAT = "agent:planner:chat:11111111-1111-4111-8111-111111111111";
const LINE =
  'This chat runs on Arc: Account pool "Default" does not allow Claude Code (it allows Arc). ' +
  "To run on Claude Code in a new chat, change the pool's allowed harnesses or pick another pool.";
const saved = { state: process.env.PLAYER_ONE_STATE_DIR, config: process.env.PLAYER_ONE_CONFIG_PATH };
let root = "";

function restore(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function clearCaches(): void {
  clearConfigCache();
  flushRouterCaches();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-passed-over-"));
  const workspace = path.join(root, "planner");
  fs.mkdirSync(workspace);
  process.env.PLAYER_ONE_STATE_DIR = root;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
  fs.writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH,
    JSON.stringify({
      acp: { enabled: true },
      agents: { list: [{ id: "main" }, { id: "planner", workspace, tools: { profile: "coding" } }] },
    }),
  );
  setSessionsDbPathForTests(path.join(root, "sessions.db"));
  setPlayerOneDbPathForTests(path.join(root, "1p.db"));
  setChatCatalogDbPathForTests(path.join(root, "1p.db"));
  setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
  setRoutingDbPathForTests(path.join(root, "routing.db"));
  clearCaches();
  writeAccountPool({
    id: "default",
    name: "Default",
    isDefault: true,
    accountOrder: [],
    strategy: { kind: "inherit" },
    allowedHarnesses: ["arc"],
  });
  state.agentCommand.mockReset().mockResolvedValue({ payloads: [], meta: {} });
  state.dispatchInbound.mockReset();
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  restore("PLAYER_ONE_STATE_DIR", saved.state);
  restore("PLAYER_ONE_CONFIG_PATH", saved.config);
  clearCaches();
  fs.rmSync(root, { recursive: true, force: true });
});

/** By a rule on more than this agent: on the agent's own route the start would end instead. */
function routePlannerTo(...models: string[]): void {
  writeRoutingTable({
    rules: [{ id: "r-1", when: [{ provider: "agent", op: "in", value: ["planner", "main"] }], use: { models } }],
  });
  flushRouterCaches();
}

async function send(
  door: "agent" | "chat.send",
  id: string,
  sessionOverrides?: Record<string, unknown>,
  accepted = true,
): Promise<void> {
  const respond = vi.fn();
  const handler = door === "agent" ? agentHandlers.agent : chatHandlers["chat.send"];
  await handler({
    req: { type: "req", id, method: door },
    params: {
      sessionKey: CHAT,
      message: "hello",
      idempotencyKey: id,
      ...(sessionOverrides ? { sessionOverrides } : {}),
    },
    client: {
      connId: "conn-1",
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
        client: { id: "player-one-control-ui", mode: "webchat" },
      },
    },
    isWebchatConnect: () => true,
    respond,
    context: {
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
    },
  } as unknown as GatewayRequestHandlerOptions);
  expect(respond.mock.calls[0]?.[0], JSON.stringify(respond.mock.calls[0])).toBe(accepted);
}

/** The chat's lines about where it runs, as its transcript holds them. */
function linesAboutHarness(): string[] {
  const { entry, storePath } = loadSessionEntry(CHAT);
  if (!entry?.sessionId || !storePath) {
    return [];
  }
  const file = resolveSessionFilePath(entry.sessionId, entry, { sessionsDir: path.dirname(storePath) });
  return (fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "")
    .split("\n")
    .filter((row) => row.includes('"harness-passed-over"'))
    .map((row) => (JSON.parse(row) as { message: { content: string } }).message.content);
}

const PASSED_OVER = ["anthropic/claude-opus-4-6[harness=claude]", "anthropic/claude-opus-4-6[harness=arc]"];

describe("a new chat whose rule's harness was passed over", () => {
  it("says so once when it was sent with the agent method", async () => {
    routePlannerTo(...PASSED_OVER);
    await send("agent", "first");
    expect(linesAboutHarness()).toEqual([expect.stringContaining(LINE)]);
    await send("agent", "second");
    expect(linesAboutHarness()).toHaveLength(1);
  });

  it("says so before the message is read when it was sent with chat.send", async () => {
    routePlannerTo(...PASSED_OVER);
    let atRun: string[] = [];
    state.dispatchInbound.mockImplementation(
      async ({ replyOptions }: { replyOptions: { onSessionRowSaved?: () => Promise<void> } }) => {
        await ensureAppendableSession(CHAT);
        await replyOptions.onSessionRowSaved?.();
        atRun = linesAboutHarness();
      },
    );
    await send("chat.send", "first");
    await vi.waitFor(() => expect(atRun).toEqual([expect.stringContaining(LINE)]));
  });

  it("says so in a chat that starts with picks, and keeps the picks", async () => {
    routePlannerTo(...PASSED_OVER);
    await send("agent", "first", { thinkingLevel: "high" });
    expect(linesAboutHarness()).toEqual([expect.stringContaining(LINE)]);
    expect(loadSessionEntry(CHAT).entry).toMatchObject({ thinkingLevel: "high" });
  });

  it("makes no chat for the line when the message is refused for a pick", async () => {
    routePlannerTo(...PASSED_OVER);
    await send("agent", "first", { thinkingLevel: "no-such-level" }, false);
    expect(loadSessionEntry(CHAT).entry).toBeUndefined();
    await send("agent", "second");
    expect(linesAboutHarness()).toEqual([expect.stringContaining(LINE)]);
  });

  it("says nothing when the rule names Arc, or no harness", async () => {
    routePlannerTo("anthropic/claude-opus-4-6[harness=arc]");
    await send("agent", "first");
    expect(loadSessionEntry(CHAT).entry?.sessionId).toBeTruthy();
    expect(linesAboutHarness()).toEqual([]);
  });
});
