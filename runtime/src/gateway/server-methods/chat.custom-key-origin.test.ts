import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAgentLocalResourcePrincipalCache } from "../../agents/policy/local-resource-principal.js";
import { narrowNoticeOriginForSession, runtimeNoticeOriginForSession } from "../../agents/turn-origin.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearConfigCache, clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { clearSessionStoreCacheForTest, updateSessionStore } from "../../config/sessions/store.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { loadSessionEntry } from "../session-utils.js";
import { isCustomOperatorChatKeyEligibleForOriginStamp } from "./custom-chat-origin.js";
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

function operatorUiClient() {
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

function writeOnlyDeviceClient() {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      client: { id: "player-one-control-ui", mode: "ui", version: "1", platform: "web" },
    },
    connId: "write-only-device-conn",
  };
}

function loopbackCliClient() {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
      client: { id: "cli", mode: "cli", version: "1", platform: "linux" },
    },
    connId: "loopback-cli-conn",
    internal: { localHostOperator: true },
  };
}

function remoteCliClient() {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
      client: { id: "cli", mode: "cli", version: "1", platform: "linux" },
    },
    connId: "remote-cli-conn",
  };
}

function tuiClient(withLoopbackInternal: boolean) {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
      client: { id: "cli", mode: "ui", version: "1", platform: "linux" },
    },
    connId: withLoopbackInternal ? "loopback-tui-conn" : "remote-tui-conn",
    ...(withLoopbackInternal ? { internal: { localHostOperator: true } } : {}),
  };
}

function backendAdminClient() {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
      client: { id: "gateway-client", mode: "backend", version: "1", platform: "linux" },
    },
    connId: "backend-admin-conn",
  };
}

function acpBridgeClient() {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
      client: { id: "cli", mode: "cli", displayName: "ACP", version: "acp", platform: "linux" },
    },
    connId: "acp-bridge-conn",
  };
}

function ownerAppClient() {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
      client: { id: "player-one-app", mode: "app", displayName: "Owner app", version: "1", platform: "web" },
    },
    connId: "owner-app-conn",
    internal: {
      app: {
        source: "workspace" as const,
        name: "owner-app",
        mintedByOwner: true,
      },
    },
  };
}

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
    loadGatewayModelCatalog: vi.fn(async () => []),
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as GatewayRequestContext;
}

describe("custom operator chat keys on chat.send", () => {
  let tmpDir = "";
  let cfgPath = "";

  function writeTestConfig(cfg: PlayerOneConfig) {
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
    clearConfigCache();
    clearRuntimeConfigSnapshot();
    setRuntimeConfigSnapshot(cfg);
    invalidateAgentLocalResourcePrincipalCache();
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-custom-chat-origin-"));
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    setPlayerOneDbPathForTests(":memory:");
    setSessionsDbPathForTests(path.join(tmpDir, "sessions.db"));
    cfgPath = path.join(tmpDir, "1p.json");
    process.env.PLAYER_ONE_CONFIG_PATH = cfgPath;
    writeTestConfig({
      agents: {
        list: [
          { id: "main", default: true },
          { id: "jailed", sandbox: { mode: "all" } },
          { id: "nonmain", sandbox: { mode: "non-main" } },
          { id: "remote", runtime: { type: "a2a" } as never },
        ],
      },
      session: { dmScope: "per-channel-peer" },
      channels: {
        "custom-plugin": { enabled: true },
      } as never,
    });
    clearSessionStoreCacheForTest();
  });

  afterEach(() => {
    clearSessionStoreCacheForTest();
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    clearConfigCache();
    clearRuntimeConfigSnapshot();
    invalidateAgentLocalResourcePrincipalCache();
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

  describe("isCustomOperatorChatKeyEligibleForOriginStamp", () => {
    it("accepts plain custom keys for local non-jailed agents", () => {
      const cfg: PlayerOneConfig = {
        agents: { list: [{ id: "main", default: true }] },
        session: { dmScope: "per-channel-peer" },
      };
      expect(isCustomOperatorChatKeyEligibleForOriginStamp("agent:main:zz-custom-1", cfg)).toBe(true);
      expect(isCustomOperatorChatKeyEligibleForOriginStamp("agent:main:work-notes:2026", cfg)).toBe(true);
    });

    it("hard-excludes dashboard keys, channel DMs, groups, channels, voice, a2a, subagent, acp, software, cron, hook, and reserved namespaces", () => {
      const cfg: PlayerOneConfig = {
        agents: { list: [{ id: "main", default: true }] },
        session: { mainKey: "primary", dmScope: "per-channel-peer" },
        channels: { "custom-plugin": { enabled: true } } as never,
      };
      const excludedKeys = [
        "main",
        "global",
        "agent:main:",
        "agent:main:main",
        "agent:main:primary",
        "agent:main:primary:thread:1",
        "agent:main:dashboard:abc",
        "agent:main:aa:abc",
        "agent:main:webchat:abc",
        "agent:main:telegram:direct:12345",
        "agent:main:telegram:12345",
        "agent:main:whatsapp:dm:+15551234567",
        "agent:main:signal:default:direct:+1555",
        "agent:main:discord:guild-1:channel-2",
        "agent:main:slack:channel:c123",
        "agent:main:matrix:group:room1",
        "agent:main:feishu:direct:ou_123",
        "agent:main:teams:room-1",
        "agent:main:nc-talk:room-1",
        "agent:main:nc:room-1",
        "agent:main:urbit:ship-1",
        "agent:main:twitch-chat:chan-1",
        "agent:main:zl:peer-1",
        "agent:main:zlu:peer-1",
        "agent:main:email:thread-1",
        "agent:main:mcp:default:direct:key-1",
        "agent:main:custom-plugin:user-1",
        "agent:main:unregistered-chan:direct:alice",
        "agent:main:unregistered-chan:group:team",
        "agent:main:unregistered-chan:channel:general",
        "agent:main:voice:call-1",
        "agent:main:voice-call:call-1",
        "agent:main:a2a:0123456789abcdef",
        "agent:main:subagent:child-1",
        "agent:main:foo:subagent:child-1",
        "agent:main:acp:11111111-1111-4111-8111-111111111111",
        "agent:main:foo:acp:11111111-1111-4111-8111-111111111111",
        "agent:main:acp-bridge:11111111-1111-4111-8111-111111111111",
        "agent:main:software:ci-bot:run-1",
        "agent:main:cron:job-1",
        "agent:main:foo:cron:job-1",
        "agent:main:hook:gh-1",
        "agent:main:flowdown:run-1",
        "agent:main:foo:flowdown:run-1",
        "agent:main:openai:123",
        "agent:main:openai-user:123",
        "agent:main:work:sentry",
        "agent:main:share:tok-1",
        "agent:main:widget:w-1",
        "agent:main:public:visitor-1",
      ];
      for (const key of excludedKeys) {
        expect(isCustomOperatorChatKeyEligibleForOriginStamp(key, cfg), key).toBe(false);
      }
    });

    it("excludes every bundled extension channel id and alias declared in extension manifests", () => {
      const cfg: PlayerOneConfig = {
        agents: { list: [{ id: "main", default: true }] },
        session: { dmScope: "per-channel-peer" },
      };
      const extensionsRoot = fileURLToPath(new URL("../../../extensions", import.meta.url));
      const tokens: string[] = [];
      for (const entry of fs.readdirSync(extensionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
          continue;
        }
        const pkgPath = path.join(extensionsRoot, entry.name, "package.json");
        if (!fs.existsSync(pkgPath)) {
          continue;
        }
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
          "player-one"?: { channel?: { id?: string; aliases?: string[] } };
        };
        const channel = pkg["player-one"]?.channel;
        if (channel?.id) {
          tokens.push(channel.id);
        }
        if (Array.isArray(channel?.aliases)) {
          tokens.push(...channel.aliases);
        }
      }
      expect(tokens.length).toBeGreaterThanOrEqual(15);
      for (const token of tokens) {
        expect(isCustomOperatorChatKeyEligibleForOriginStamp(`agent:main:${token}:peer-1`, cfg), token).toBe(false);
      }
    });

    it("excludes jailed, non-main sandboxed, and remote agents", () => {
      const cfg: PlayerOneConfig = {
        agents: {
          list: [
            { id: "main", default: true },
            { id: "jailed", sandbox: { mode: "all" } },
            { id: "nonmain", sandbox: { mode: "non-main" } },
            { id: "remote", runtime: { type: "a2a" } as never },
          ],
        },
      };
      expect(isCustomOperatorChatKeyEligibleForOriginStamp("agent:jailed:zz-custom-1", cfg)).toBe(false);
      expect(isCustomOperatorChatKeyEligibleForOriginStamp("agent:nonmain:zz-custom-1", cfg)).toBe(false);
      expect(isCustomOperatorChatKeyEligibleForOriginStamp("agent:remote:zz-custom-1", cfg)).toBe(false);
      expect(isCustomOperatorChatKeyEligibleForOriginStamp("agent:passthrough:zz-custom-1", cfg)).toBe(false);
      expect(isCustomOperatorChatKeyEligibleForOriginStamp("agent:engram:zz-custom-1", cfg)).toBe(false);
    });
  });

  it("stamps messageOrigin=operator on a brand-new custom key from the operator connection so notice ceilings resolve operator", async () => {
    const customKey = "agent:main:zz-custom-1";
    // Control before send: an unrecorded custom key fails closed in receiverSessionCeiling.
    expect(narrowNoticeOriginForSession({ sessionKey: customKey, origin: "operator" }).origin).toBeUndefined();

    const respond = vi.fn();
    await chatHandlers["chat.send"]({
      params: { sessionKey: customKey, message: "hello custom chat", idempotencyKey: "idem-custom-new" },
      respond: respond as never,
      req: { type: "req", id: "req-custom-1", method: "chat.send" } as never,
      client: operatorUiClient() as never,
      isWebchatConnect: () => true,
      context: createContext(),
    });
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ status: "started" }), undefined, {
      runId: "idem-custom-new",
    });
    expect(loadSessionEntry(customKey).entry?.messageOrigin).toBe("operator");
    expect(narrowNoticeOriginForSession({ sessionKey: customKey, origin: "operator" }).origin).toBe("operator");
    expect(runtimeNoticeOriginForSession({ sessionKey: customKey }).origin).toBe("operator");
  });

  it("stamps messageOrigin=operator through storeStartPicks on valid overrides and leaves no row on refused overrides", async () => {
    const pickedKey = "agent:main:zz-custom-picked";
    const respondOk = vi.fn();
    await chatHandlers["chat.send"]({
      params: {
        sessionKey: pickedKey,
        message: "hello with thinking pick",
        idempotencyKey: "idem-custom-picked-ok",
        sessionOverrides: { thinkingLevel: "low" },
      },
      respond: respondOk as never,
      req: { type: "req", id: "req-custom-pick-ok", method: "chat.send" } as never,
      client: operatorUiClient() as never,
      isWebchatConnect: () => true,
      context: createContext(),
    });
    expect(respondOk).toHaveBeenCalledWith(true, expect.objectContaining({ status: "started" }), undefined, {
      runId: "idem-custom-picked-ok",
    });
    const pickedEntry = loadSessionEntry(pickedKey).entry;
    expect(pickedEntry?.messageOrigin).toBe("operator");
    expect(pickedEntry?.thinkingLevel).toBe("low");

    const refusedKey = "agent:main:zz-custom-refused-pick";
    const respondRefused = vi.fn();
    await chatHandlers["chat.send"]({
      params: {
        sessionKey: refusedKey,
        message: "hello with invalid thinking pick",
        idempotencyKey: "idem-custom-picked-bad",
        sessionOverrides: { thinkingLevel: "not-a-valid-level" },
      },
      respond: respondRefused as never,
      req: { type: "req", id: "req-custom-pick-bad", method: "chat.send" } as never,
      client: operatorUiClient() as never,
      isWebchatConnect: () => true,
      context: createContext(),
    });
    expect(respondRefused).toHaveBeenCalledWith(false, undefined, expect.anything());
    expect(loadSessionEntry(refusedKey).entry).toBeUndefined();
  });

  it("never overwrites an existing unstamped or outside-origin custom-key row and leaves dashboard keys and agent RPC untouched", async () => {
    const existingUnstamped = "agent:main:zz-custom-existing-unstamped";
    const loadedUnstamped = loadSessionEntry(existingUnstamped);
    await updateSessionStore(loadedUnstamped.storePath, "test:seed-unstamped", (store) => {
      store[existingUnstamped] = { sessionId: "sid-existing-unstamped", updatedAt: Date.now() };
    });
    await chatHandlers["chat.send"]({
      params: { sessionKey: existingUnstamped, message: "follow up", idempotencyKey: "idem-existing-unstamped" },
      respond: vi.fn() as never,
      req: { type: "req", id: "req-existing-1", method: "chat.send" } as never,
      client: operatorUiClient() as never,
      isWebchatConnect: () => true,
      context: createContext(),
    });
    expect(loadSessionEntry(existingUnstamped).entry?.messageOrigin).toBeUndefined();

    const existingApi = "agent:main:zz-custom-existing-api";
    const loadedApi = loadSessionEntry(existingApi);
    await updateSessionStore(loadedApi.storePath, "test:seed-api", (store) => {
      store[existingApi] = { sessionId: "sid-existing-api", updatedAt: Date.now(), messageOrigin: "api" };
    });
    await chatHandlers["chat.send"]({
      params: { sessionKey: existingApi, message: "follow up", idempotencyKey: "idem-existing-api" },
      respond: vi.fn() as never,
      req: { type: "req", id: "req-existing-2", method: "chat.send" } as never,
      client: operatorUiClient() as never,
      isWebchatConnect: () => true,
      context: createContext(),
    });
    expect(loadSessionEntry(existingApi).entry?.messageOrigin).toBe("api");

    // Control: dashboard keys stay unrecorded on operator chat.send.
    const dashboardKey = "agent:main:dashboard:operator-fresh";
    await chatHandlers["chat.send"]({
      params: { sessionKey: dashboardKey, message: "hello", idempotencyKey: "idem-dashboard-fresh" },
      respond: vi.fn() as never,
      req: { type: "req", id: "req-dash-1", method: "chat.send" } as never,
      client: operatorUiClient() as never,
      isWebchatConnect: () => true,
      context: createContext(),
    });
    expect(loadSessionEntry(dashboardKey).entry?.messageOrigin).toBeUndefined();

    // Control: agent RPC does not stamp custom keys with messageOrigin="operator".
    const agentRpcCustomKey = "agent:main:zz-custom-via-agent-rpc";
    const respondAgent = vi.fn();
    await agentHandlers.agent({
      params: { message: "hello", sessionKey: agentRpcCustomKey, idempotencyKey: "idem-agent-rpc-custom" },
      respond: respondAgent as never,
      req: { type: "req", id: "req-agent-custom", method: "agent" } as never,
      client: operatorUiClient() as never,
      isWebchatConnect: () => true,
      context: createContext(),
    });
    expect(respondAgent).toHaveBeenCalledWith(true, expect.objectContaining({ status: "accepted" }), undefined, {
      runId: "idem-agent-rpc-custom",
    });
    expect(loadSessionEntry(agentRpcCustomKey).entry?.messageOrigin).toBeUndefined();
  });

  it("never stamps messageOrigin=operator for non-owner devices, CLI/TUI, apps, provenance-declared sends, or excluded key shapes", async () => {
    const cases: Array<{
      name: string;
      sessionKey: string;
      client: Record<string, unknown>;
      extraParams?: Record<string, unknown>;
      expectedOrigin: string | undefined;
    }> = [
      {
        name: "write-only device",
        sessionKey: "agent:main:zz-custom-write-only",
        client: writeOnlyDeviceClient(),
        expectedOrigin: "api",
      },
      {
        name: "loopback CLI / TUI",
        sessionKey: "agent:main:zz-custom-loopback-cli",
        client: loopbackCliClient(),
        expectedOrigin: undefined,
      },
      {
        name: "non-loopback CLI",
        sessionKey: "agent:main:zz-custom-remote-cli",
        client: remoteCliClient(),
        expectedOrigin: undefined,
      },
      {
        name: "loopback TUI (id=cli, mode=ui)",
        sessionKey: "agent:main:zz-custom-loopback-tui",
        client: tuiClient(true),
        expectedOrigin: undefined,
      },
      {
        name: "direct TUI (id=cli, mode=ui, internal=undefined)",
        sessionKey: "agent:main:zz-custom-direct-tui",
        client: tuiClient(false),
        expectedOrigin: undefined,
      },
      {
        name: "non-UI backend admin client",
        sessionKey: "agent:main:zz-custom-backend-admin",
        client: backendAdminClient(),
        expectedOrigin: undefined,
      },
      {
        name: "owner app",
        sessionKey: "agent:main:zz-custom-owner-app",
        client: ownerAppClient(),
        expectedOrigin: undefined,
      },
      {
        name: "non-owner app",
        sessionKey: "agent:main:zz-custom-non-owner-app",
        client: nonOwnerAppClient(),
        expectedOrigin: "api",
      },
      {
        name: "provenance-declared ACP bridge send",
        sessionKey: "agent:main:zz-custom-declared-prov",
        client: acpBridgeClient(),
        extraParams: {
          systemInputProvenance: { kind: "external_user", sourceChannel: "acp" },
        },
        expectedOrigin: undefined,
      },
      {
        name: "channel DM key from operator connection",
        sessionKey: "agent:main:telegram:direct:99999",
        client: operatorUiClient(),
        expectedOrigin: undefined,
      },
      {
        name: "group key from operator connection",
        sessionKey: "agent:main:custom:group:room-1",
        client: operatorUiClient(),
        expectedOrigin: undefined,
      },
      {
        name: "voice key from operator connection",
        sessionKey: "agent:main:voice:call-9",
        client: operatorUiClient(),
        expectedOrigin: undefined,
      },
      {
        name: "jailed agent custom key",
        sessionKey: "agent:jailed:zz-custom-jailed",
        client: operatorUiClient(),
        expectedOrigin: undefined,
      },
      {
        name: "non-main sandboxed agent custom key",
        sessionKey: "agent:nonmain:zz-custom-nonmain",
        client: operatorUiClient(),
        expectedOrigin: undefined,
      },
    ];

    for (const [index, testCase] of cases.entries()) {
      const idem = `idem-custom-neg-${index}`;
      const respond = vi.fn();
      await chatHandlers["chat.send"]({
        params: {
          sessionKey: testCase.sessionKey,
          message: "hello",
          idempotencyKey: idem,
          ...testCase.extraParams,
        },
        respond: respond as never,
        req: { type: "req", id: `req-neg-${index}`, method: "chat.send" } as never,
        client: testCase.client as never,
        isWebchatConnect: () => false,
        context: createContext(),
      });
      expect(respond, testCase.name).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ status: "started" }),
        undefined,
        {
          runId: idem,
        },
      );
      expect(loadSessionEntry(testCase.sessionKey).entry?.messageOrigin, testCase.name).toBe(testCase.expectedOrigin);
    }
  });
});
