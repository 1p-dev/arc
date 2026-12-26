import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * A person's new chat on a harness that runs unfenced on Arc's own computer opens with the one-time warning, written
 * into the chat ahead of its first turn, through each door a person starts one by.
 *
 * Real: `chat.send`, the `agent` RPC, routing, the opening, the notice writer, session store and transcript. Doubled:
 * the harness process (`initializeSession` records its session row as the ACP manager does) and the run.
 */

const state = vi.hoisted(() => ({ run: vi.fn(), started: [] as string[] }));

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

vi.mock("../../commands/agent.js", () => ({ agentCommand: state.run, agentCommandFromIngress: state.run }));
vi.mock("../../auto-reply/dispatch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/dispatch.js")>()),
  dispatchInboundMessage: state.run,
}));

vi.mock("../../acp/control-plane/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../acp/control-plane/manager.js")>()),
  getAcpSessionManager: () => ({
    resolveSession: () => ({ kind: "none" as const, sessionKey: "" }),
    hasRunningTurn: () => false,
    isSettingUpTurn: () => false,
    hasLiveTurn: () => false,
    initializeSession: async (input: { cfg: PlayerOneConfig; sessionKey: string; agent: string }) => {
      state.started.push(input.sessionKey);
      const target = createSessionTarget({
        sessionKey: input.sessionKey,
        kind: "harness",
        harness: "claude",
        place: { kind: "gateway" },
        recordedAt: 1,
      });
      if (!target.ok) {
        throw new Error(target.error);
      }
      await upsertAcpSessionMeta({
        cfg: input.cfg,
        sessionKey: input.sessionKey,
        sessionTarget: target.target,
        mutate: () => ({
          backend: "arc-harness",
          agent: input.agent,
          runtimeSessionName: input.sessionKey,
          mode: "persistent",
          state: "idle",
          lastActivityAt: 1,
        }),
      });
    },
  }),
}));

const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { upsertAcpSessionMeta } = await import("../../acp/runtime/session-meta.js");
const { __resetGatewayUnfencedWarningsForTest, claimGatewayUnfencedWarning, GATEWAY_UNFENCED_HARNESS_WARNING } =
  await import("../../agents/agent-harness/gateway-unfenced-warning.js");
const { openHarnessAgentChat } = await import("../../agents/agent-harness/open-chat.js");
const { defaultAgentHarnessRow, setAgentHarness } = await import("../../agents/agent-harness/store.js");
const { saveAuthProfileStore } = await import("../../agents/auth-profiles/store.js");
const { invalidateAgentLocalResourcePrincipalCache } = await import("../../agents/policy/local-resource-principal.js");
const { writeAccountPool } = await import("../../agents/routing/pools-store.js");
const { flushRouterCaches } = await import("../../agents/routing/router.js");
const { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } =
  await import("../../agents/routing/store.js");
const { __clearAllowlistCache } = await import("../../agents/tools/policy/allowlist.js");
const { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } = await import("../../chat-catalog/store.js");
const { clearConfigCache, loadConfig } = await import("../../config/config.js");
const { resolveSessionFilePath } = await import("../../config/sessions.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../../config/sessions/sessions-db.js");
const { createSessionTarget } = await import("../../sessions/session-target.js");
const { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } = await import("../method-scopes.js");
const { loadSessionEntry } = await import("../session-utils.js");
const { agentHandlers } = await import("./agent.js");
const { chatHandlers } = await import("./chat.js");

type Door = "chat.send" | "agent";

/** An ordinary agent a routing rule sends to Claude Code, and a harness agent with folder reach. */
const ordinaryChat = (n: number) => `agent:planner:chat:${n}1111111-1111-4111-8111-111111111111`;
const harnessChat = (n: number) => `agent:robin:acp:${n}2222222-2222-4222-8222-222222222222`;

let env: ReturnType<typeof createA2aTestEnvironment>;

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

/** The warnings in the chat's transcript, as the entries the chat page reads. */
function warningsIn(sessionKey: string): unknown[] {
  const { entry, storePath } = loadSessionEntry(sessionKey);
  if (!entry?.sessionId) {
    return [];
  }
  const file = resolveSessionFilePath(entry.sessionId, entry, { sessionsDir: path.dirname(storePath) });
  if (!fs.existsSync(file)) {
    return [];
  }
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.includes(GATEWAY_UNFENCED_HARNESS_WARNING))
    .map((line) => (JSON.parse(line) as { message?: { playerOneSystem?: unknown } }).message?.playerOneSystem);
}

/** Sends a person's message through a door; answers how many warnings the chat held as its turn began. */
async function send(door: Door, sessionKey: string): Promise<number | undefined> {
  let atTurnStart: number | undefined;
  state.run.mockImplementation(async () => {
    atTurnStart ??= warningsIn(sessionKey).length;
    return { payloads: [] };
  });
  const params = {
    sessionKey,
    message: "hello",
    idempotencyKey: `${door}-${sessionKey}-${state.run.mock.calls.length}`,
  };
  await (door === "agent" ? agentHandlers.agent : chatHandlers["chat.send"])({
    req: { id: "req-1", type: "req", method: door, params },
    params,
    client: {
      connId: "conn-browser",
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
        client: { id: "player-one-control-ui", mode: "webchat" },
      },
    } as never,
    isWebchatConnect: () => true,
    respond: vi.fn(),
    context: createContext(),
  });
  await vi.waitFor(() => expect(atTurnStart).toBeDefined());
  return atTurnStart;
}

beforeEach(async () => {
  env = createA2aTestEnvironment("harness-start-warning-");
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
  setRoutingDbPathForTests(path.join(env.directory, "routing.db"));
  const config = {
    acp: { enabled: true },
    agents: {
      list: [
        { id: "main", default: true },
        { id: "planner", tools: { profile: "coding" } },
      ],
    },
  };
  fs.writeFileSync(path.join(env.directory, "1p.json"), JSON.stringify(config));
  clearConfigCache();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
  saveAuthProfileStore({
    version: 1,
    profiles: {
      "anthropic:sub": { type: "oauth", provider: "anthropic", access: "tok", expires: Date.now() + 3_600_000 },
    },
    usageStats: {},
    accountPlace: { "anthropic:sub": "routable" },
  });
  writeAccountPool({
    id: "default",
    name: "Default Pool",
    isDefault: true,
    strategy: { kind: "inherit" },
    accountOrder: ["anthropic:sub"],
    allowedHarnesses: ["arc", "claude"],
  });
  writeRoutingTable({
    rules: [
      {
        id: "planner-rule",
        when: [{ provider: "agent", value: "planner" }],
        use: { models: ["anthropic/claude-opus-4-6[harness=claude]"] },
      },
    ],
  });
  flushRouterCaches();
  await setAgentHarness({
    ...defaultAgentHarnessRow("robin", "claude"),
    model: "anthropic/claude-opus-4-6",
    reach: "folder",
  });
  __resetGatewayUnfencedWarningsForTest();
  state.started = [];
  state.run.mockReset();
});

afterEach(() => {
  __resetGatewayUnfencedWarningsForTest();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  flushRouterCaches();
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
  clearConfigCache();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
});

describe("the warning a new chat on an unfenced harness opens with", () => {
  const cases: Array<[Door, string, (n: number) => string]> = [
    ["chat.send", "a rule-routed ordinary agent", ordinaryChat],
    ["agent", "a rule-routed ordinary agent", ordinaryChat],
    ["chat.send", "a harness agent with folder reach", harnessChat],
    ["agent", "a harness agent with folder reach", harnessChat],
  ];
  it.each(cases)("%s: %s gets it once, ahead of the first turn", async (door, _agent, chat) => {
    expect(await send(door, chat(1))).toBe(1);
    await send(door, chat(1));
    expect(warningsIn(chat(1))).toEqual([
      expect.objectContaining({
        type: "system-notice",
        severity: "warn",
        data: { source: "harness-start", event: "gateway-unfenced" },
      }),
    ]);
    expect(await send(door, chat(2))).toBe(0);
    expect(state.started).toEqual([chat(1), chat(2)]);
  });

  it("goes to the next chat when the first could not take it, which still opens", async () => {
    const open = (n: number, appendNotice: () => Promise<{ ok: boolean; error?: string }>) =>
      openHarnessAgentChat(
        {
          cfg: loadConfig(),
          sessionKey: harnessChat(n),
          readEntry: () => loadSessionEntry(harnessChat(n)).entry,
          byPerson: true,
        },
        {
          initialize: async (input) => {
            const { getAcpSessionManager } = await import("../../acp/control-plane/manager.js");
            await getAcpSessionManager().initializeSession({ ...input, mode: "persistent" });
          },
          appendNotice,
        },
      );
    expect(await open(1, async () => ({ ok: false, error: "disk full" }))).toEqual({ kind: "opened" });
    expect(await open(2, async () => Promise.reject(new Error("lane closed")))).toEqual({ kind: "opened" });
    expect(await send("chat.send", harnessChat(3))).toBe(1);
  });

  it("still reaches the person's chat after an agent was told in its own start's answer", async () => {
    const start = { agentId: "planner", harness: "claude", agentKind: "ordinary" } as const;
    expect(claimGatewayUnfencedWarning(start).warnedNow).toBe(true);
    expect(claimGatewayUnfencedWarning(start).warnedNow).toBe(false);
    expect(await send("agent", ordinaryChat(1))).toBe(1);
  });
});
