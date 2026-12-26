import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  notifyOperator,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../../channels/operator/registry.js";
import { installOperatorChatBridge, type OperatorChatBridge } from "../../channels/operator/request-entries.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { isOperatorDismissCaller } from "./operator-answer-origin.js";
import { operatorHandlers } from "./operator.js";
import type { GatewayClient } from "./types.js";

const CREATOR_CHAT = "agent:main:aa:dismiss-creator";
const REPLY_TARGET_CHAT = "agent:main:aa:dismiss-reply";

type DeliveredTurn = Parameters<OperatorChatBridge["deliverTurn"]>[0];

let deliveredTurns: DeliveredTurn[];
let uninstallBridge: (() => void) | undefined;

function makeClient(overrides: Partial<GatewayClient> = {}): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.admin", "operator.write"],
      client: {
        id: GATEWAY_CLIENT_IDS.CONTROL_UI,
        mode: "webchat",
        version: "1.0.0",
        platform: "web",
      },
    },
    ...overrides,
  } as GatewayClient;
}

const WEB_UI_CLIENT = makeClient();
const MOBILE_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write"],
    client: { id: GATEWAY_CLIENT_IDS.IOS_APP, mode: "ui", version: "1.0.0", platform: "ios" },
  },
} as Partial<GatewayClient>);
const CLI_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write"],
    client: { id: GATEWAY_CLIENT_IDS.CLI, mode: "cli", version: "1.0.0", platform: "linux" },
  },
} as Partial<GatewayClient>);
const ARC_OWN_APP_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.write"],
    client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, mode: "backend", version: "1.0.0", platform: "web" },
  },
  internal: {
    app: {
      source: "arc",
      name: "arc-live",
      title: "Live arc",
      scopeProjectId: "00000000-0000-0000-0000-000000000000",
      credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- test mark
      mintedByOwner: true,
    },
  },
} as Partial<GatewayClient>);
const NON_OWNER_APP_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.write"],
    client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "webchat", version: "1.0.0", platform: "web" },
  },
  internal: {
    app: {
      source: "arc",
      name: "arc-live",
      title: "Live arc",
      scopeProjectId: "00000000-0000-0000-0000-000000000000",
      credential: `appcred_${"b".repeat(32)}`, // secret-scan-ok -- test mark
    },
  },
} as Partial<GatewayClient>);
const AGENT_TOOL_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.write"],
    client: {
      id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
      displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME,
      mode: "backend",
      version: "1.0.0",
      platform: "linux",
    },
  },
} as Partial<GatewayClient>);
const LOOPBACK_BACKEND_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.write"],
    client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, mode: "backend", version: "1.0.0", platform: "linux" },
  },
} as Partial<GatewayClient>);
const LOCAL_CAPABILITY_CLIENT = makeClient({
  internal: {
    localRuntimeCapability: { capabilityId: "cap-1", sessionKey: CREATOR_CHAT },
  },
} as Partial<GatewayClient>);
const MCP_API_KEY_CLIENT = makeClient({
  internal: {
    apiKeyCaller: {
      keyId: "key-1",
      contactId: "contact-harness",
      displayName: "Codex",
      scopes: ["operator.write"],
      allowedMethods: new Set(["operator.dismissRequest"]),
    },
  },
} as unknown as Partial<GatewayClient>);
const PLATFORM_CALLER_CLIENT = makeClient({
  internal: {
    platformCaller: {
      actor: "control-plane",
      expiresAtMs: Date.now() + 60_000,
      checkMethod: () => true,
      end: () => {},
    },
  },
} as unknown as Partial<GatewayClient>);
const NODE_ROLE_CLIENT = makeClient({
  connect: {
    role: "node",
    scopes: ["operator.write"],
    client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "webchat", version: "1.0.0", platform: "web" },
  },
} as Partial<GatewayClient>);

async function callDismiss(
  params: Record<string, unknown>,
  client: GatewayClient | null | undefined,
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  let out = { ok: false, payload: {} as Record<string, unknown> };
  await operatorHandlers["operator.dismissRequest"]({
    params,
    client,
    respond: (ok: boolean, payload: unknown) => {
      out = { ok, payload: (payload ?? {}) as Record<string, unknown> };
    },
  } as never);
  return out;
}

async function callCancel(
  params: Record<string, unknown>,
  client: GatewayClient | null | undefined,
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  let out = { ok: false, payload: {} as Record<string, unknown> };
  await operatorHandlers["operator.cancelRequest"]({
    params,
    client,
    respond: (ok: boolean, payload: unknown) => {
      out = { ok, payload: (payload ?? {}) as Record<string, unknown> };
    },
  } as never);
  return out;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-15T00:10:00.000Z"));
  setOrchestrationDbPathForTests(":memory:");
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  deliveredTurns = [];
  registerNotificationChannel(
    createWebUiNotificationChannel({ emitAlert: () => undefined, hasConnectedBrowser: () => false }),
  );
  setOperatorConfigReader(() => ({
    channels: {},
    routing: { default: ["in-app"], normal: ["in-app"], urgent: ["in-app"], low: ["in-app"] },
  }));
  setOperatorOutboundSender(async () => ({ ok: true }));
  uninstallBridge = installOperatorChatBridge({
    appendPassive: async () => {},
    deliverTurn: async (turn) => {
      deliveredTurns.push(turn);
    },
    chatTitle: () => "Test Chat",
  });
});

afterEach(() => {
  uninstallBridge?.();
  uninstallBridge = undefined;
  stopOperatorDeadlineTimer();
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
});

describe("isOperatorDismissCaller & operator.dismissRequest caller authorization", () => {
  it.each([
    ["Web UI", WEB_UI_CLIENT],
    ["Mobile operator client", MOBILE_CLIENT],
    ["Operator CLI", CLI_CLIENT],
    ["Arc's own app minted by owner", ARC_OWN_APP_CLIENT],
  ])("allows %s to dismiss an entry", async (_label, client) => {
    expect(isOperatorDismissCaller(client)).toBe(true);
    const asked = await askOperator({
      question: "Dismiss me?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
      replyTo: REPLY_TARGET_CHAT,
    });
    const res = await callDismiss({ requestId: asked.requestId, undoWindowMs: 0 }, client);
    expect(res.ok).toBe(true);
    expect((res.payload.request as { status: string }).status).toBe("dismissed");
    expect(getOperatorRequest(asked.requestId)?.status).toBe("dismissed");
    expect(deliveredTurns).toHaveLength(1);
    expect(deliveredTurns[0].sessionKey).toBe(REPLY_TARGET_CHAT);
    expect(deliveredTurns[0].input.data).toMatchObject({ event: "dismissed", requestId: asked.requestId });
    // Cross-session replyTo dismissal NEVER stamps "operator", even from Web UI / Arc app
    expect(deliveredTurns[0].input.origin).toBe("api");
  });

  it("stamps origin 'operator' only for operator chat connections dismissing the asking chat itself, and 'api' for CLI", async () => {
    // Web UI dismissing asking chat itself -> origin: "operator"
    const qUi = await askOperator({
      question: "Dismiss from Web UI?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    expect((await callDismiss({ requestId: qUi.requestId, undoWindowMs: 0 }, WEB_UI_CLIENT)).ok).toBe(true);
    expect(deliveredTurns.at(-1)?.input.origin).toBe("operator");

    // Arc's own owner-minted app dismissing asking chat itself -> origin: "operator"
    const qApp = await askOperator({
      question: "Dismiss from Live arc?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    expect((await callDismiss({ requestId: qApp.requestId, undoWindowMs: 0 }, ARC_OWN_APP_CLIENT)).ok).toBe(true);
    expect(deliveredTurns.at(-1)?.input.origin).toBe("operator");

    // Operator CLI is admitted by isOperatorDismissCaller, NOT isOperatorChatConnection -> origin: "api"
    const qCli = await askOperator({
      question: "Dismiss from CLI?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    expect((await callDismiss({ requestId: qCli.requestId, undoWindowMs: 0 }, CLI_CLIENT)).ok).toBe(true);
    expect(deliveredTurns.at(-1)?.input.origin).toBe("api");
  });

  it("caps via to 64 chars and strips non-string/extra fields from dismissedFrom", async () => {
    const asked = await askOperator({
      question: "Sanitize dismiss metadata?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    const longVia = "x".repeat(120);
    const res = await callDismiss(
      {
        requestId: asked.requestId,
        via: longVia,
        from: {
          senderId: "  user-1  ",
          displayName: 42,
          conversationId: "conv-9",
          injectedField: "must-drop",
        },
      },
      WEB_UI_CLIENT,
    );
    expect(res.ok).toBe(true);
    const stored = getOperatorRequest(asked.requestId)!;
    expect(stored.dismissedVia).toBe("x".repeat(64));
    expect(stored.dismissedFrom).toEqual({ senderId: "user-1", conversationId: "conv-9" });
  });

  it("operator.cancelRequest ignores spoofed params via/from and uses connection identity or in-app", async () => {
    const qUi = await askOperator({
      question: "Cancel from UI with spoofed params?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    const resUi = await callCancel(
      { requestId: qUi.requestId, via: "telegram", from: { displayName: "Spoofed" } },
      WEB_UI_CLIENT,
    );
    expect(resUi.ok).toBe(true);
    expect(deliveredTurns.at(-1)?.input.data).toMatchObject({ event: "withdrawn", via: "in-app" });
    expect(deliveredTurns.at(-1)?.input.text).not.toContain("telegram");
    expect(deliveredTurns.at(-1)?.input.origin).toBe("api");

    const qApp = await askOperator({
      question: "Cancel from Live arc with spoofed params?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    const resApp = await callCancel(
      { requestId: qApp.requestId, via: "telegram", from: { displayName: "Spoofed" } },
      ARC_OWN_APP_CLIENT,
    );
    expect(resApp.ok).toBe(true);
    expect(deliveredTurns.at(-1)?.input.data).toMatchObject({ event: "withdrawn", via: "arc-app" });
    expect(deliveredTurns.at(-1)?.input.text).toContain("from the Live arc app");
    expect(deliveredTurns.at(-1)?.input.origin).toBe("api");
  });

  it("records Arc's own app dismissal from the server-side mark and ignores spoofed via/from params", async () => {
    const asked = await askOperator({
      question: "Dismiss from Live arc?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    const res = await callDismiss(
      { requestId: asked.requestId, via: "telegram", from: { displayName: "Spoofed" }, undoWindowMs: 0 },
      ARC_OWN_APP_CLIENT,
    );
    expect(res.ok).toBe(true);
    const stored = getOperatorRequest(asked.requestId)!;
    expect(stored.dismissedVia).toBe("arc-app");
    expect(stored.dismissedFrom?.displayName).toBe("Live arc");
    expect(deliveredTurns[0].input.text).toContain("from the Live arc app");
  });

  it.each([
    ["agent tool", AGENT_TOOL_CLIENT],
    ["loopback gateway-client", LOOPBACK_BACKEND_CLIENT],
    ["local runtime capability", LOCAL_CAPABILITY_CLIENT],
    ["MCP API key", MCP_API_KEY_CLIENT],
    ["platform caller", PLATFORM_CALLER_CLIENT],
    ["non-owner app", NON_OWNER_APP_CLIENT],
    [
      "write-only device",
      makeClient({
        connect: {
          role: "operator",
          scopes: ["operator.read", "operator.write"],
          client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "webchat", version: "1.0.0", platform: "web" },
        },
      } as Partial<GatewayClient>),
    ],
    ["non-operator role", NODE_ROLE_CLIENT],
    ["missing client (null)", null],
    ["missing client (undefined)", undefined],
  ])("refuses %s and leaves the entry untouched with zero turns delivered", async (_label, client) => {
    expect(isOperatorDismissCaller(client)).toBe(false);
    const asked = await askOperator({
      question: "Must stay pending",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    const res = await callDismiss({ requestId: asked.requestId, undoWindowMs: 0 }, client);
    expect(res.ok).toBe(false);
    expect(res.payload.error).toBe("operator_only");
    expect(getOperatorRequest(asked.requestId)?.status).toBe("pending");
    expect(deliveredTurns).toHaveLength(0);
  });

  it("allows dismissing an unread kind:info entry and refuses already-settled entries without duplicate turns", async () => {
    const info = await notifyOperator({
      message: "Daily report",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
      kind: "info",
      cancelReason: "info_only",
      replyTo: REPLY_TARGET_CHAT,
    });
    const first = await callDismiss({ requestId: info.requestId, undoWindowMs: 0 }, WEB_UI_CLIENT);
    expect(first.ok).toBe(true);
    expect(getOperatorRequest(info.requestId)?.status).toBe("dismissed");
    expect(getOperatorRequest(info.requestId)?.unread).toBeUndefined();
    expect(deliveredTurns).toHaveLength(1);

    // Second dismiss is refused with already_dismissed and sends no second turn
    const second = await callDismiss({ requestId: info.requestId }, WEB_UI_CLIENT);
    expect(second.ok).toBe(false);
    expect(second.payload.error).toBe("already_dismissed");
    expect(deliveredTurns).toHaveLength(1);

    // Already-answered entry cannot be dismissed
    const answered = await askOperator({
      question: "Already answered?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    await respondToOperatorRequest({ requestId: answered.requestId, answer: "Yes", via: "in-app" });
    const afterAnswer = await callDismiss({ requestId: answered.requestId }, WEB_UI_CLIENT);
    expect(afterAnswer.ok).toBe(false);
    expect(afterAnswer.payload.error).toBe("already_answered");
  });
});
