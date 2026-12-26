import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "./types.js";

/**
 * A new chat's first message with a model picked that its account pool can't run, at each door the chat page sends one
 * through. The doors, the routing, the pools and the session store are the real ones; the message is refused before
 * anything a test would have to stand in for.
 */

vi.mock("../../commands/agent.js", () => {
  const run = vi.fn(async () => ({ payloads: [] }));
  return { agentCommand: run, agentCommandFromIngress: run };
});

vi.mock("../../sessions/chat-attachment-manifest.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/chat-attachment-manifest.js")>()),
  requireChatAttachmentRefsAccess: async () => undefined,
}));

const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { openHarnessAgentChat } = await import("../../agents/agent-harness/open-chat.js");
const { saveAuthProfileStore } = await import("../../agents/auth-profiles/store.js");
const { writeAccountPool } = await import("../../agents/routing/pools-store.js");
const { flushRouterCaches } = await import("../../agents/routing/router.js");
const { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } =
  await import("../../agents/routing/store.js");
const { clearModelAccountRefusals, noteModelRefusedByAccount } = await import("../../canon/model-account-refusal.js");
const { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } = await import("../../chat-catalog/store.js");
const { clearConfigCache, loadConfig } = await import("../../config/config.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../../config/sessions/sessions-db.js");
const { closeOrchestrationDb } = await import("../../player-one-db/orchestration-store.js");
const { loadSessionEntry } = await import("../session-utils.js");
const { agentHandlers } = await import("./agent.js");
const { chatHandlers } = await import("./chat.js");
const { chatQueueHandlers } = await import("./chat-queue.js");
const { firstModelCheck } = await import("./first-model-refusal.js");
const { PICKED_MODEL_REFUSED_REASON } = await import("../../sessions/picked-model-refused.js");

const CHAT = "agent:planner:chat:33333333-3333-4333-8333-333333333333";
const KIMI = "kimi/kimi-for-coding";
const CLAUDE = "anthropic/claude-opus-5-5";
const CATALOG = [
  { provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { provider: "kimi", id: "kimi-for-coding", name: "Kimi for Coding" },
];
const VOICE_NOTE = {
  workspaceId: "ws-1",
  path: "uploads/voice-1.webm",
  fileName: "voice-1.webm",
  mimeType: "audio/webm",
  size: 2048,
  origin: "voice-recorder",
};

let env: ReturnType<typeof createA2aTestEnvironment>;

function clientOf(id: string, mode: string, internal?: Record<string, unknown>) {
  return {
    connId: "conn-1",
    connect: {
      role: "operator",
      scopes: ["operator.read", "operator.write", "operator.admin"],
      client: { id, mode },
    },
    ...(internal ? { internal } : {}),
  } as never;
}
const PAGE = clientOf("player-one-control-ui", "webchat");

function check(picks: { model?: string | null; poolId?: string | null }, client: never = PAGE) {
  return firstModelCheck({
    client,
    cfg: loadConfig(),
    sessionKey: CHAT,
    picks,
    readEntry: () => undefined,
    loadGatewayModelCatalog: async () => CATALOG,
  });
}

const ON = { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" };
const OFF = { ...ON, allowed: false };

function saveAccounts(extra: Record<string, unknown> = {}): void {
  saveAuthProfileStore({
    version: 1,
    profiles: {
      "anthropic:work": { type: "api_key", provider: "anthropic", key: "k-a" }, // secret-scan-ok: inert fixture
      "kimi:code": { type: "api_key", provider: "kimi", key: "k-k" }, // secret-scan-ok: inert fixture
    },
    accountPlace: { "anthropic:work": "routable", "kimi:code": "routable" },
    arcUse: { "anthropic:work": ON, "kimi:code": ON },
    ...extra,
  } as Parameters<typeof saveAuthProfileStore>[0]);
}

function pool(id: string, accountOrder: string[]): void {
  writeAccountPool({ id, name: id, isDefault: id === "default", accountOrder, strategy: { kind: "inherit" } });
}

beforeEach(() => {
  env = createA2aTestEnvironment("first-model-refusal-");
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
  setRoutingDbPathForTests(path.join(env.directory, "routing.db"));
  fs.writeFileSync(
    path.join(env.directory, "1p.json"),
    JSON.stringify({ agents: { list: [{ id: "main", default: true }, { id: "planner" }] } }),
  );
  clearConfigCache();
  saveAccounts();
  pool("default", ["anthropic:work"]);
  pool("kimi-pool", ["kimi:code"]);
  writeRoutingTable({ default: { models: [CLAUDE] } });
  flushRouterCaches();
});

afterEach(() => {
  clearModelAccountRefusals();
  closeOrchestrationDb();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  flushRouterCaches();
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
});

describe("a new chat's first message with a model its account pool can't run", () => {
  it.each([
    ["agent", { message: "hello" }],
    ["chat.send", { message: "/status" }],
    ["chat.queue.enqueue", { kind: "message", text: "", attachments: [VOICE_NOTE] }],
  ] as const)("is refused by %s with the reason, and makes no chat", async (door, message) => {
    const respond = vi.fn();
    const params = { sessionKey: CHAT, idempotencyKey: "m-1", ...message, sessionOverrides: { model: KIMI } };
    await { ...agentHandlers, ...chatHandlers, ...chatQueueHandlers }[door]({
      req: { id: "r-1", type: "req", method: door, params },
      params,
      client: PAGE,
      isWebchatConnect: () => true,
      respond,
      context: {
        dedupe: new Map(),
        chatAbortControllers: new Map(),
        loadGatewayModelCatalog: async () => CATALOG,
        logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
      } as unknown as GatewayRequestContext,
    });
    expect(respond).toHaveBeenCalledTimes(1);
    const [ok, , error] = respond.mock.calls[0] ?? [];
    expect(ok).toBe(false);
    expect(error).toMatchObject({ details: { reason: PICKED_MODEL_REFUSED_REASON, model: KIMI } });
    expect(error.message).toBe(
      "This chat can't start on Kimi for Coding: No account for Kimi for Coding is in default. Nothing was sent. Pick another model or choose Your routing, then send the message again.",
    );
    expect(loadSessionEntry(CHAT).entry).toBeUndefined();
  });

  it("is refused where a rule's harness is passed over for Arc", async () => {
    writeAccountPool({
      id: "default",
      name: "default",
      isDefault: true,
      accountOrder: ["anthropic:work"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["arc"],
    });
    writeRoutingTable({ default: { models: [`${CLAUDE}[harness=claude]`, `${CLAUDE}[harness=arc]`] } });
    flushRouterCaches();
    const opened = await openHarnessAgentChat({
      cfg: loadConfig(),
      sessionKey: CHAT,
      readEntry: () => undefined,
      byPerson: true,
      model: KIMI,
      refuseStartOnArc: check({ model: KIMI }),
    });
    expect(opened).toMatchObject({ kind: "refused", details: { reason: PICKED_MODEL_REFUSED_REASON, model: KIMI } });
  });

  it("is judged by the pool picked with it", async () => {
    expect(await check({ model: KIMI, poolId: "kimi-pool" })?.()).toBeUndefined();
    expect(await check({ model: CLAUDE, poolId: "kimi-pool" })?.()).toMatchObject({ details: { model: CLAUDE } });
  });

  it("is refused when the model's only account is outside the pool and off in Arc", async () => {
    saveAccounts({ arcUse: { "anthropic:work": ON, "kimi:code": OFF } });
    expect(await check({ model: KIMI })?.()).toMatchObject({
      message: expect.stringContaining("No account for Kimi for Coding is in default"),
      details: { model: KIMI },
    });
  });

  it("is refused when one account outside the pool is off in Arc and another is on", async () => {
    saveAccounts({
      profiles: {
        "anthropic:work": { type: "api_key", provider: "anthropic", key: "k-a" }, // secret-scan-ok: inert fixture
        "kimi:code": { type: "api_key", provider: "kimi", key: "k-k" }, // secret-scan-ok: inert fixture
        "kimi:spare": { type: "api_key", provider: "kimi", key: "k-s" }, // secret-scan-ok: inert fixture
      },
      arcUse: { "anthropic:work": ON, "kimi:code": OFF, "kimi:spare": ON },
    });
    expect(await check({ model: KIMI })?.()).toMatchObject({ details: { model: KIMI } });
  });

  it("starts when the pool's own account for the model is off in Arc", async () => {
    saveAccounts({ arcUse: { "anthropic:work": ON, "kimi:code": OFF } });
    expect(await check({ model: KIMI, poolId: "kimi-pool" })?.()).toBeUndefined();
  });

  it("always starts on Your routing", () => {
    expect(check({ model: null })).toBeUndefined();
    expect(check({ poolId: "kimi-pool" })).toBeUndefined();
  });

  it("starts while the model is only unavailable now", async () => {
    noteModelRefusedByAccount({ provider: "anthropic", modelId: "claude-opus-5-5", profileId: "anthropic:work" });
    expect(await check({ model: CLAUDE })?.()).toBeUndefined();
    clearModelAccountRefusals();
    saveAccounts({ usageStats: { "anthropic:work": { cooldownUntil: Date.now() + 600_000 } } });
    expect(await check({ model: CLAUDE })?.()).toBeUndefined();
  });

  it.each([
    ["a phone app", clientOf("player-one-ios", "ui"), true],
    ["the queue's own dispatch", clientOf("player-one-control-ui", "webchat", { operatorQueuedMessage: true }), false],
    ["a backend client", clientOf("gateway-client", "backend"), false],
    ["the command line", clientOf("cli", "cli"), false],
  ])("asks only a sender that shows the answer: %s", (_name, client, asked) => {
    expect(check({ model: KIMI }, client) !== undefined).toBe(asked);
  });
});
