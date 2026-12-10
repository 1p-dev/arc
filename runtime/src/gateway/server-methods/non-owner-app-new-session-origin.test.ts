import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { clearSessionStoreCacheForTest, updateSessionStore } from "../../config/sessions/store.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { loadSessionEntry } from "../session-utils.js";
import type { GatewayRequestContext } from "./types.js";

vi.mock("../../chat-catalog/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../chat-catalog/store.js")>()),
  recordExternalUserActivity: vi.fn(),
}));

vi.mock("../../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: vi.fn(
    async (params: {
      dispatcher: {
        sendFinalReply: (p: { text: string }) => boolean;
        markComplete: () => void;
        waitForIdle: () => Promise<void>;
      };
    }) => {
      params.dispatcher.sendFinalReply({ text: "ok" });
      params.dispatcher.markComplete();
      await params.dispatcher.waitForIdle();
      return { ok: true };
    },
  ),
}));

vi.mock("../../commands/agent.js", () => ({
  agentCommand: vi.fn(async () => ({ payloads: [], meta: { durationMs: 1 } })),
  agentCommandFromIngress: vi.fn(async () => ({ payloads: [], meta: { durationMs: 1 } })),
}));

const { agentHandlers } = await import("./agent.js");
const { chatHandlers } = await import("./chat.js");

const PREV_STATE_DIR = process.env.PLAYER_ONE_STATE_DIR;
const PREV_CONFIG_PATH = process.env.PLAYER_ONE_CONFIG_PATH;

function nonOwnerAppClient() {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      client: { id: "player-one-app", mode: "app", displayName: "Non-owner app", version: "1", platform: "web" },
    },
    connId: "non-owner-app-conn",
    internal: {
      app: {
        source: "workspace" as const,
        name: "non-owner-app",
        mintedByOwner: false,
      },
    },
  };
}

function operatorClient() {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
      client: { id: "player-one-control-ui", mode: "ui", version: "1", platform: "web" },
    },
    connId: "operator-ui-conn",
  };
}

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    broadcastToConnIds: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    deps: {} as never,
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as GatewayRequestContext;
}

describe("agent and chat.send stamp messageOrigin=api on new rows created by non-owner apps", () => {
  let tmpDir = "";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-non-owner-app-session-"));
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    setPlayerOneDbPathForTests(":memory:");
    setSessionsDbPathForTests(path.join(tmpDir, "sessions.db"));
    const cfgPath = path.join(tmpDir, "1p.json");
    const cfg = {
      agents: { list: [{ id: "main", default: true }] },
      session: { dmScope: "per-channel-peer" },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
    process.env.PLAYER_ONE_CONFIG_PATH = cfgPath;
    clearConfigCache();
    clearRuntimeConfigSnapshot();
    setRuntimeConfigSnapshot(cfg as never);
    clearSessionStoreCacheForTest();
  });

  afterEach(() => {
    clearSessionStoreCacheForTest();
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    clearConfigCache();
    clearRuntimeConfigSnapshot();
    if (PREV_STATE_DIR === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = PREV_STATE_DIR;
    }
    if (PREV_CONFIG_PATH === undefined) {
      delete process.env.PLAYER_ONE_CONFIG_PATH;
    } else {
      process.env.PLAYER_ONE_CONFIG_PATH = PREV_CONFIG_PATH;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("agent stamps messageOrigin=api on a brand-new dashboard row for a non-owner app, leaving operator and existing rows untouched", async () => {
    const appKey = "agent:main:dashboard:agent-non-owner-new";
    const respondApp = vi.fn();
    await agentHandlers.agent({
      params: { message: "hello", sessionKey: appKey, idempotencyKey: "idem-agent-app-new" },
      respond: respondApp as never,
      req: { type: "req", id: "req-1", method: "agent" } as never,
      client: nonOwnerAppClient() as never,
      isWebchatConnect: () => false,
      context: createContext(),
    });
    expect(respondApp).toHaveBeenCalledWith(true, expect.objectContaining({ status: "accepted" }), undefined, {
      runId: "idem-agent-app-new",
    });
    expect(loadSessionEntry(appKey).entry?.messageOrigin).toBe("api");

    // Control: operator creating a brand-new dashboard row stays unstamped (not "api").
    const opKey = "agent:main:dashboard:agent-operator-new";
    const respondOp = vi.fn();
    await agentHandlers.agent({
      params: { message: "hello", sessionKey: opKey, idempotencyKey: "idem-agent-op-new" },
      respond: respondOp as never,
      req: { type: "req", id: "req-2", method: "agent" } as never,
      client: operatorClient() as never,
      isWebchatConnect: () => true,
      context: createContext(),
    });
    expect(respondOp).toHaveBeenCalledWith(true, expect.objectContaining({ status: "accepted" }), undefined, {
      runId: "idem-agent-op-new",
    });
    expect(loadSessionEntry(opKey).entry?.messageOrigin).toBeUndefined();

    // Control: non-owner app targeting an already-existing unstamped row does not mutate its messageOrigin.
    const existingKey = "agent:main:dashboard:agent-existing-op";
    const loadedExisting = loadSessionEntry(existingKey);
    await updateSessionStore(loadedExisting.storePath, "test:seed", (store) => {
      store[existingKey] = { sessionId: "sess-existing-agent", updatedAt: Date.now() };
    });
    await agentHandlers.agent({
      params: { message: "follow up", sessionKey: existingKey, idempotencyKey: "idem-agent-app-existing" },
      respond: vi.fn() as never,
      req: { type: "req", id: "req-3", method: "agent" } as never,
      client: nonOwnerAppClient() as never,
      isWebchatConnect: () => false,
      context: createContext(),
    });
    expect(loadSessionEntry(existingKey).entry?.messageOrigin).toBeUndefined();
  });

  it("chat.send stamps messageOrigin=api on a brand-new dashboard row for a non-owner app, leaving operator and existing rows untouched", async () => {
    const appKey = "agent:main:dashboard:chat-non-owner-new";
    const respondApp = vi.fn();
    await chatHandlers["chat.send"]({
      params: { sessionKey: appKey, message: "hello", idempotencyKey: "idem-chat-app-new" },
      respond: respondApp as never,
      req: { type: "req", id: "req-chat-1", method: "chat.send" } as never,
      client: nonOwnerAppClient() as never,
      isWebchatConnect: () => false,
      context: createContext(),
    });
    expect(respondApp).toHaveBeenCalledWith(true, expect.objectContaining({ status: "started" }), undefined, {
      runId: "idem-chat-app-new",
    });
    expect(loadSessionEntry(appKey).entry?.messageOrigin).toBe("api");

    // Control: operator creating a brand-new dashboard row does not get messageOrigin="api".
    const opKey = "agent:main:dashboard:chat-operator-new";
    const respondOp = vi.fn();
    await chatHandlers["chat.send"]({
      params: { sessionKey: opKey, message: "hello", idempotencyKey: "idem-chat-op-new" },
      respond: respondOp as never,
      req: { type: "req", id: "req-chat-2", method: "chat.send" } as never,
      client: operatorClient() as never,
      isWebchatConnect: () => true,
      context: createContext(),
    });
    expect(respondOp).toHaveBeenCalledWith(true, expect.objectContaining({ status: "started" }), undefined, {
      runId: "idem-chat-op-new",
    });
    expect(loadSessionEntry(opKey).entry?.messageOrigin).toBeUndefined();

    // Control: non-owner app sending to an already-existing unstamped row does not mutate its messageOrigin.
    const existingKey = "agent:main:dashboard:chat-existing-op";
    const loadedExisting = loadSessionEntry(existingKey);
    await updateSessionStore(loadedExisting.storePath, "test:seed", (store) => {
      store[existingKey] = { sessionId: "sess-existing-chat", updatedAt: Date.now() };
    });
    await chatHandlers["chat.send"]({
      params: { sessionKey: existingKey, message: "follow up", idempotencyKey: "idem-chat-app-existing" },
      respond: vi.fn() as never,
      req: { type: "req", id: "req-chat-3", method: "chat.send" } as never,
      client: nonOwnerAppClient() as never,
      isWebchatConnect: () => false,
      context: createContext(),
    });
    expect(loadSessionEntry(existingKey).entry?.messageOrigin).toBeUndefined();
  });
});
