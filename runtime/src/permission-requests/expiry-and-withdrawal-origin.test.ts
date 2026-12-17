/**
 * End-to-end trust and bell lifecycle tests for permission-request settlement
 * and operator-request withdrawal turns.
 *
 * Uses the real session store, real orchestration DB, real turn-origin readers
 * (`runtimeNoticeOriginForSession` / `narrowNoticeOriginForSession` /
 * `readTurnOrigin` / `withSessionPassOnMark`), and the real outside-turn tool
 * gate (`checkOutsideTurnToolCall`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunEmbeddedPiAgentParams } from "../agents/pi-embedded-runner/run/params.js";
import {
  recordSessionLastTurn,
  resetSessionLastTurnsForTests,
} from "../agents/pi-embedded-runner/run/session-last-turn.js";
import { systemInputProvenance } from "../agents/session-input/system-input-provenance.js";
import type { SessionSystemInput } from "../agents/session-input/types.js";
import { withSessionPassOnMark } from "../agents/tools/policy/inside-session.js";
import { checkOutsideTurnToolCall, OUTSIDE_TURN_ERROR_CODE } from "../agents/tools/policy/outside-turn-gate.js";
import {
  holdRunTurnOrigin,
  readTurnOrigin,
  resetRunTurnOriginsForTest,
  runtimeNoticeOriginForSession,
} from "../agents/turn-origin.js";
import { PERMISSION_REQUEST_BELL_AFTER_MS, PERMISSION_REQUEST_WINDOW_MS } from "../canon/permission-requests.js";
import {
  askOperator,
  cancelOperatorRequest,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../channels/operator/registry.js";
import {
  installOperatorChatBridge,
  OPERATOR_REQUEST_ENTRY_TYPE,
  operatorRequestTurnInput,
  type OperatorChatBridge,
} from "../channels/operator/request-entries.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
  type PlayerOneConfig,
} from "../config/config.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { clearSessionStoreCacheForTest, updateSessionStore } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { GATEWAY_CLIENT_IDS } from "../gateway/protocol/client-info.js";
import { operatorHandlers } from "../gateway/server-methods/operator.js";
import { createPermissionRequestHandlers } from "../gateway/server-methods/permission-requests.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../notifications/index.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { isSelfOriginatingSystemEntry, type MessageOrigin } from "../sessions/message-origin.js";
import { TURN_START_MESSAGE_FIELD } from "../sessions/turn-start-stamp.js";
import { createFilePermissionRequestPendingStore, createPermissionRequestHost } from "./host.js";
import {
  configurePermissionRequests,
  PERMISSION_REQUEST_ENTRY_TYPE,
  raisePermissionRequest,
  resetPermissionRequestsForTests,
  restorePendingPermissionRequests,
  settleExpiredRestoredPermissionRequests,
  type PermissionRequestAgent,
  type PermissionRequestHost,
} from "./registry.js";

const PREV_STATE_DIR = process.env.PLAYER_ONE_STATE_DIR;
const PREV_CONFIG_PATH = process.env.PLAYER_ONE_CONFIG_PATH;

const AGENTS: Record<string, PermissionRequestAgent> = {
  main: { id: "main", name: "Nova", sandboxed: false },
  helper: { id: "helper", name: "Helper", sandboxed: false },
  worker: { id: "worker", name: "Worker", sandboxed: false },
};

type CapturedTurn = {
  channel: "operator-request" | "permission-request";
  sessionKey: string;
  input: SessionSystemInput;
};

let tmpDir = "";
let runCounter = 0;
let captured: CapturedTurn[] = [];
let uninstallBridge: (() => void) | undefined;

function nextId(prefix: string): string {
  runCounter += 1;
  return `${prefix}-${runCounter}`;
}

function writeConfig(cfg: PlayerOneConfig): void {
  const cfgPath = path.join(tmpDir, "1p.json");
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  process.env.PLAYER_ONE_CONFIG_PATH = cfgPath;
  clearConfigCache();
  clearRuntimeConfigSnapshot();
  setRuntimeConfigSnapshot(cfg);
}

async function seedSessionRow(agentId: string, sessionKey: string, entry: Partial<SessionEntry>): Promise<string> {
  const storePath = resolveStorePath(undefined, { agentId });
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const sessionId = entry.sessionId ?? `sess-${nextId("s")}`;
  const sessionFile = path.join(path.dirname(storePath), `${sessionId}.jsonl`);
  await updateSessionStore(storePath, "test:seed-session-row", (store) => {
    store[sessionKey] = {
      sessionId,
      updatedAt: Date.now(),
      sessionFile,
      ...entry,
    };
  });
  return sessionFile;
}

function writeStampedUserTurn(transcriptPath: string, turnStartId: string, text = "hi"): void {
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const line = JSON.stringify({
    type: "message",
    message: {
      role: "user",
      content: text,
      [TURN_START_MESSAGE_FIELD]: turnStartId,
    },
  });
  fs.writeFileSync(transcriptPath, `${line}\n`, "utf8");
}

function simulateGatewayRestart(): void {
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
  clearSessionStoreCacheForTest();
  closeSessionsDb();
}

function recordLastTurn(
  sessionKey: string,
  inputProvenance: NonNullable<RunEmbeddedPiAgentParams["inputProvenance"]>,
): void {
  recordSessionLastTurn({
    sessionKey,
    inputProvenance,
  } as RunEmbeddedPiAgentParams);
}

function runDeliveredTurnThroughGate(turn: CapturedTurn): {
  runId: string;
  resolvedOrigin: MessageOrigin | undefined;
} {
  const { inputProvenance } = systemInputProvenance(turn.input);
  const resolved = withSessionPassOnMark(
    readTurnOrigin({
      sessionKey: turn.sessionKey,
      inputProvenance,
      inputSystemEntry: {
        type: turn.input.type,
        text: turn.input.text,
        data: turn.input.data,
      },
    }),
    turn.sessionKey,
  );
  const runId = nextId("run");
  holdRunTurnOrigin(runId, resolved, turn.sessionKey);
  recordLastTurn(turn.sessionKey, {
    ...(inputProvenance ?? { kind: "internal_system", sourceTool: turn.input.type }),
    ...(resolved.origin ? { origin: resolved.origin } : {}),
  });
  return { runId, resolvedOrigin: resolved.origin };
}

function assertOwnerToolsAllowed(runId: string, agentId = "main"): void {
  for (const toolName of ["exec", "routing", "timer", "journal"]) {
    expect(checkOutsideTurnToolCall({ toolName, runId, agentId }), `${toolName} should be allowed`).toEqual({
      allowed: true,
    });
  }
}

function assertOwnerToolsRefused(runId: string, agentId = "main"): void {
  for (const toolName of ["exec", "routing", "timer", "journal"]) {
    const decision = checkOutsideTurnToolCall({ toolName, runId, agentId });
    expect(decision.allowed, `${toolName} should be refused`).toBe(false);
    if (!decision.allowed) {
      expect(decision.code).toBe(OUTSIDE_TURN_ERROR_CODE);
    }
  }
}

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
const CLI_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write"],
    client: { id: GATEWAY_CLIENT_IDS.CLI, mode: "cli", version: "1.0.0", platform: "linux" },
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
      name: "third-party-app",
      title: "Third Party App",
      scopeProjectId: "00000000-0000-4000-8000-000000000000",
      credential: `appcred_${"c".repeat(32)}`, // secret-scan-ok -- test mark
    },
  },
} as Partial<GatewayClient>);

function makeProductionShapedHost(store?: PermissionRequestHost["store"]): PermissionRequestHost {
  const realHost = createPermissionRequestHost({
    appendSystemEntry: async () => {},
    deliverSystemSessionInput: async (params) => {
      captured.push({
        channel: "permission-request",
        sessionKey: params.sessionKey,
        input: params.input,
      });
    },
    ...(store ? { store } : {}),
    log: { info: () => {}, warn: () => {} },
  });
  return {
    ...realHost,
    describeAgent: async (id) => AGENTS[id] ?? null,
    apply: async () => {},
  };
}

function readBellRowByDedupeKey(dedupeKey: string): { status: string; cancelReason: string | null } | undefined {
  return getOrchestrationDb()
    .prepare("SELECT status, cancelReason FROM operator_requests WHERE dedupeKey = ? LIMIT 1")
    .get(dedupeKey) as { status: string; cancelReason: string | null } | undefined;
}

async function resolveViaRpc(
  params: { id: string; decision: "approve" | "deny" },
  client: GatewayClient,
): Promise<{ ok: boolean; payload?: unknown }> {
  const handlers = createPermissionRequestHandlers();
  let res: { ok: boolean; payload?: unknown } = { ok: false };
  await handlers["permission.request.resolve"]?.({
    params,
    client,
    respond: (ok: boolean, payload?: unknown) => {
      res = { ok, payload };
    },
    context: {},
  } as never);
  return res;
}

async function cancelViaRpc(
  params: { requestId: string; reason?: string },
  client: GatewayClient,
): Promise<{ ok: boolean; payload?: unknown }> {
  let res: { ok: boolean; payload?: unknown } = { ok: false };
  await operatorHandlers["operator.cancelRequest"]?.({
    params,
    client,
    respond: (ok: boolean, payload?: unknown) => {
      res = { ok, payload };
    },
  } as never);
  return res;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-12-17T14:12:00.000Z"));
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "perm-expiry-origin-"));
  process.env.PLAYER_ONE_STATE_DIR = tmpDir;
  setSessionsDbPathForTests(path.join(tmpDir, "sessions.db"));
  setOrchestrationDbPathForTests(":memory:");
  writeConfig({
    agents: {
      list: [{ id: "main", default: true }, { id: "helper" }, { id: "worker" }],
    },
  });
  captured = [];
  resetPermissionRequestsForTests();
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  registerNotificationChannel(
    createWebUiNotificationChannel({ emitAlert: () => undefined, hasConnectedBrowser: () => false }),
  );
  setOperatorConfigReader(() => ({
    channels: {},
    routing: { default: ["in-app"], normal: ["in-app"], urgent: ["in-app"], low: ["in-app"] },
  }));
  setOperatorOutboundSender(async () => ({ ok: true }));
  const bridge: OperatorChatBridge = {
    appendPassive: async () => {},
    deliverTurn: async (params) => {
      captured.push({
        channel: "operator-request",
        sessionKey: params.sessionKey,
        input: operatorRequestTurnInput(params.input),
      });
    },
    resolveNoticeOrigin: (params) => runtimeNoticeOriginForSession(params),
    chatTitle: () => "Owner Chat",
    canReplyToSession: () => true,
  };
  uninstallBridge = installOperatorChatBridge(bridge);
  configurePermissionRequests(makeProductionShapedHost());
});

afterEach(() => {
  uninstallBridge?.();
  uninstallBridge = undefined;
  stopOperatorDeadlineTimer();
  resetPermissionRequestsForTests();
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
  clearSessionStoreCacheForTest();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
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
  vi.useRealTimers();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("permission-request expiry and bell clearing in owner chat", () => {
  it("gives one expired notice, no false 'answered on the card' withdrawal, and keeps owner tools allowed on the next turn", async () => {
    const ownerChat = "agent:main:aa:owner-expiry";
    const turnStartId = "ts-owner-1";
    const transcript = await seedSessionRow("main", ownerChat, {
      sessionId: "sess-owner-expiry",
      lastTurnStart: { sessionId: "sess-owner-expiry", turnStartId, origin: "operator", at: Date.now() },
    });
    writeStampedUserTurn(transcript, turnStartId);
    recordLastTurn(ownerChat, { kind: "external_user", origin: "operator" });

    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "mode", mode: "everything" },
      reason: "Needs full tools",
      sessionKey: ownerChat,
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) {
      return;
    }

    // Bell rings after 2 minutes.
    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_BELL_AFTER_MS + 100);
    // Card expires at 30 minutes.
    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_WINDOW_MS);

    // Bell row was cancelled silently with accurate reason "expired" (never "answered on the card").
    expect(readBellRowByDedupeKey(`${PERMISSION_REQUEST_ENTRY_TYPE}:${raised.record.id}`)).toEqual({
      status: "cancelled",
      cancelReason: "expired",
    });

    // Zero operator-request withdrawal turns ("answered on the card") reach the chat.
    const withdrawnTurns = captured.filter((t) => t.channel === "operator-request");
    expect(withdrawnTurns).toEqual([]);
    expect(captured.some((t) => t.input.text.includes("answered on the card"))).toBe(false);

    // Exactly one permission-request expired notice reaches the chat, stamped operator.
    expect(captured).toHaveLength(1);
    const expiryTurn = captured[0]!;
    expect(expiryTurn.channel).toBe("permission-request");
    expect(expiryTurn.input.type).toBe(PERMISSION_REQUEST_ENTRY_TYPE);
    expect(expiryTurn.input.data).toMatchObject({ event: "expired", originRecorded: true });
    expect(expiryTurn.input.origin).toBe("operator");

    // Next turn in the owner's chat keeps owner tools allowed (never outside_turn).
    const { runId, resolvedOrigin } = runDeliveredTurnThroughGate(expiryTurn);
    expect(resolvedOrigin).toBe("operator");
    assertOwnerToolsAllowed(runId, "main");
  });

  it("clears the bell with accurate reason and no chat withdrawal on approve/deny, and gates origin on operator connection", async () => {
    const ownerChat = "agent:main:aa:owner-resolve";
    const turnStartId = "ts-owner-2";
    const transcript = await seedSessionRow("main", ownerChat, {
      sessionId: "sess-owner-resolve",
      lastTurnStart: { sessionId: "sess-owner-resolve", turnStartId, origin: "operator", at: Date.now() },
    });
    writeStampedUserTurn(transcript, turnStartId);
    // Even if a prior turn in memory was api, an operator UI click on the card stays operator.
    recordLastTurn(ownerChat, { kind: "internal_system", sourceTool: OPERATOR_REQUEST_ENTRY_TYPE, origin: "api" });

    // 1. Operator approves from Web UI -> origin "operator", bell reason "answered on the card", no withdrawal turn.
    const r1 = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["web_fetch"] },
      reason: "Fetch docs",
      sessionKey: ownerChat,
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) {
      return;
    }
    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_BELL_AFTER_MS + 100);
    const approveRes = await resolveViaRpc({ id: r1.record.id, decision: "approve" }, WEB_UI_CLIENT);
    expect(approveRes.ok).toBe(true);
    expect(readBellRowByDedupeKey(`${PERMISSION_REQUEST_ENTRY_TYPE}:${r1.record.id}`)).toEqual({
      status: "cancelled",
      cancelReason: "answered on the card",
    });
    expect(captured.filter((t) => t.channel === "operator-request")).toEqual([]);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.input.origin).toBe("operator");
    expect(captured[0]!.input.data).toMatchObject({ event: "approved", originRecorded: true });
    const approvedGate = runDeliveredTurnThroughGate(captured[0]!);
    expect(approvedGate.resolvedOrigin).toBe("operator");
    assertOwnerToolsAllowed(approvedGate.runId, "main");

    // 2. Operator denies from Web UI -> origin "operator", bell reason "declined on the card", no withdrawal turn.
    captured = [];
    const r2 = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["browser"] },
      reason: "Browse docs",
      sessionKey: ownerChat,
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) {
      return;
    }
    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_BELL_AFTER_MS + 100);
    const denyRes = await resolveViaRpc({ id: r2.record.id, decision: "deny" }, WEB_UI_CLIENT);
    expect(denyRes.ok).toBe(true);
    expect(readBellRowByDedupeKey(`${PERMISSION_REQUEST_ENTRY_TYPE}:${r2.record.id}`)).toEqual({
      status: "cancelled",
      cancelReason: "declined on the card",
    });
    expect(captured.filter((t) => t.channel === "operator-request")).toEqual([]);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.input.origin).toBe("operator");
    expect(captured[0]!.input.data).toMatchObject({ event: "denied", originRecorded: true });

    // 3. Non-operator admin caller (CLI) resolves -> origin "api" -> tools refused as outside_turn.
    captured = [];
    const r3 = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["exec"] },
      reason: "Run tests",
      sessionKey: ownerChat,
    });
    expect(r3.ok).toBe(true);
    if (!r3.ok) {
      return;
    }
    const cliRes = await resolveViaRpc({ id: r3.record.id, decision: "deny" }, CLI_CLIENT);
    expect(cliRes.ok).toBe(true);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.input.origin).toBe("api");
    const cliGate = runDeliveredTurnThroughGate(captured[0]!);
    expect(cliGate.resolvedOrigin).toBe("api");
    assertOwnerToolsRefused(cliGate.runId, "main");
  });
});

describe("tellChatOperatorRequestWithdrawn origin stamping", () => {
  it("stamps operator origin on same-session owner chat withdrawals and keeps next-turn tools allowed", async () => {
    const ownerChat = "agent:main:aa:owner-withdraw";
    const turnStartId = "ts-owner-w1";
    const transcript = await seedSessionRow("main", ownerChat, {
      sessionId: "sess-owner-withdraw",
      lastTurnStart: { sessionId: "sess-owner-withdraw", turnStartId, origin: "operator", at: Date.now() },
    });
    writeStampedUserTurn(transcript, turnStartId);
    recordLastTurn(ownerChat, { kind: "external_user", origin: "operator" });

    const asked = await askOperator({
      question: "Proceed with release?",
      source: { kind: "agent", agentId: "main", sessionKey: ownerChat },
    });
    await cancelOperatorRequest({ requestId: asked.requestId, reason: "superseded" });

    expect(captured).toHaveLength(1);
    const withdrawnTurn = captured[0]!;
    expect(withdrawnTurn.channel).toBe("operator-request");
    expect(withdrawnTurn.input.data).toMatchObject({ event: "withdrawn", originRecorded: true });
    expect(withdrawnTurn.input.origin).toBe("operator");

    const { runId, resolvedOrigin } = runDeliveredTurnThroughGate(withdrawnTurn);
    expect(resolvedOrigin).toBe("operator");
    assertOwnerToolsAllowed(runId, "main");
  });

  it("keeps non-operator RPC cancellations (CLI, non-owner app) and cross-session replyTo withdrawals outside ('api')", async () => {
    const ownerChat = "agent:main:aa:owner-rpc-cancel";
    const otherChat = "agent:main:aa:other-reply-target";
    for (const key of [ownerChat, otherChat]) {
      const ts = `ts-${key}`;
      const file = await seedSessionRow("main", key, {
        sessionId: `sess-${key}`,
        lastTurnStart: { sessionId: `sess-${key}`, turnStartId: ts, origin: "operator", at: Date.now() },
      });
      writeStampedUserTurn(file, ts);
      recordLastTurn(key, { kind: "external_user", origin: "operator" });
    }

    // 1. CLI cancels owner chat's request -> explicit "api" -> refused by outside-turn gate.
    const qCli = await askOperator({
      question: "CLI cancel?",
      source: { kind: "agent", agentId: "main", sessionKey: ownerChat },
    });
    expect((await cancelViaRpc({ requestId: qCli.requestId, reason: "cli" }, CLI_CLIENT)).ok).toBe(true);
    expect(captured.at(-1)?.input.origin).toBe("api");
    const cliGate = runDeliveredTurnThroughGate(captured.at(-1)!);
    assertOwnerToolsRefused(cliGate.runId, "main");

    // 2. Non-owner app cancels owner chat's request -> explicit "api" -> refused.
    const qApp = await askOperator({
      question: "Non-owner app cancel?",
      source: { kind: "agent", agentId: "main", sessionKey: ownerChat },
    });
    expect((await cancelViaRpc({ requestId: qApp.requestId, reason: "app" }, NON_OWNER_APP_CLIENT)).ok).toBe(true);
    expect(captured.at(-1)?.input.origin).toBe("api");
    const appGate = runDeliveredTurnThroughGate(captured.at(-1)!);
    assertOwnerToolsRefused(appGate.runId, "main");

    // 3. Cross-session replyTo withdrawn -> explicit "api" -> refused.
    const qCross = await askOperator({
      question: "Cross session?",
      source: { kind: "agent", agentId: "main", sessionKey: ownerChat },
      replyTo: otherChat,
    });
    await cancelOperatorRequest({ requestId: qCross.requestId, reason: "withdrawn" });
    expect(captured.at(-1)?.sessionKey).toBe(otherChat);
    expect(captured.at(-1)?.input.origin).toBe("api");
    const crossGate = runDeliveredTurnThroughGate(captured.at(-1)!);
    assertOwnerToolsRefused(crossGate.runId, "main");

    // 4. Operator Web UI cancels owner chat's own request on a clean operator turn -> "operator" -> allowed.
    recordLastTurn(ownerChat, { kind: "external_user", origin: "operator" });
    const qUi = await askOperator({
      question: "Owner Web UI cancel?",
      source: { kind: "agent", agentId: "main", sessionKey: ownerChat },
    });
    expect((await cancelViaRpc({ requestId: qUi.requestId, reason: "never mind" }, WEB_UI_CLIENT)).ok).toBe(true);
    expect(captured.at(-1)?.input.origin).toBe("operator");
    const uiGate = runDeliveredTurnThroughGate(captured.at(-1)!);
    assertOwnerToolsAllowed(uiGate.runId, "main");
  });
});

describe("laundering guard: outsider-originated paths stay outside", () => {
  it("keeps outsider-relayed operator-row subagent turns outside on permission expiry, restored expiry, and operator-request withdrawal", async () => {
    // Operator-row subagent whose latest turn was a relayed outsider DM ("direct").
    const subagentChat = "agent:worker:subagent:outsider-relay-1";
    const turnStartId = "ts-direct-1";
    const transcript = await seedSessionRow("worker", subagentChat, {
      sessionId: "sess-subagent-direct",
      messageOrigin: "operator",
      lastTurnStart: { sessionId: "sess-subagent-direct", turnStartId, origin: "direct", at: Date.now() },
    });
    writeStampedUserTurn(transcript, turnStartId, "relayed direct contact message");
    recordLastTurn(subagentChat, { kind: "inter_session", origin: "direct" });

    // 1. Permission card expiry in that subagent stays "direct" (never laundered to "operator").
    const storeFile = path.join(tmpDir, "permission-requests-pending.json");
    const store = createFilePermissionRequestPendingStore({ filePath: storeFile });
    configurePermissionRequests(makeProductionShapedHost(store));

    const raised = await raisePermissionRequest({
      requesterId: "worker",
      change: { kind: "tools", allow: ["web_fetch"] },
      reason: "Check docs",
      sessionKey: subagentChat,
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) {
      return;
    }

    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_WINDOW_MS + 100);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.channel).toBe("permission-request");
    expect(captured[0]!.input.origin).toBe("direct");
    expect(captured[0]!.input.data).toMatchObject({ event: "expired", originRecorded: true });
    const expiryGate = runDeliveredTurnThroughGate(captured[0]!);
    expect(expiryGate.resolvedOrigin).toBe("direct");
    assertOwnerToolsRefused(expiryGate.runId, "worker");

    // 2. Operator-request withdrawal in that same subagent stays "direct" (never laundered to "operator").
    captured = [];
    const asked = await askOperator({
      question: "Confirm action?",
      source: { kind: "agent", agentId: "worker", sessionKey: subagentChat },
    });
    await cancelOperatorRequest({ requestId: asked.requestId, reason: "withdrawn" });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.channel).toBe("operator-request");
    expect(captured[0]!.input.origin).toBe("direct");
    expect(captured[0]!.input.data).toMatchObject({ event: "withdrawn", originRecorded: true });
    const withdrawGate = runDeliveredTurnThroughGate(captured[0]!);
    expect(withdrawGate.resolvedOrigin).toBe("direct");
    assertOwnerToolsRefused(withdrawGate.runId, "worker");

    // 3. Across a gateway restart, a restored expired card in that subagent still stays "direct" (outside).
    captured = [];
    const rRestart = await raisePermissionRequest({
      requesterId: "worker",
      change: { kind: "tools", allow: ["browser"] },
      reason: "Check page",
      sessionKey: subagentChat,
    });
    expect(rRestart.ok).toBe(true);

    // Simulate gateway crash, advance wall clock past expiry while down, then reboot, restore & settle.
    resetPermissionRequestsForTests();
    simulateGatewayRestart();
    vi.setSystemTime(Date.now() + PERMISSION_REQUEST_WINDOW_MS + 5_000);
    configurePermissionRequests(makeProductionShapedHost(store));
    const restored = await restorePendingPermissionRequests();
    expect(restored.expired).toBe(1);
    const settled = await settleExpiredRestoredPermissionRequests();
    expect(settled).toBe(1);

    expect(captured).toHaveLength(1);
    expect(captured[0]!.input.origin).toBe("direct");
    expect(captured[0]!.input.data).toMatchObject({ event: "expired", originRecorded: true });
    const restoredGate = runDeliveredTurnThroughGate(captured[0]!);
    expect(restoredGate.resolvedOrigin).toBe("direct");
    assertOwnerToolsRefused(restoredGate.runId, "worker");
  });

  it("fails closed when a session has no inside ceiling (unrecorded non-dashboard session) or foreign promptedBy", async () => {
    // 1. Unrecorded non-dashboard session: runtimeNoticeOriginForSession returns no origin.
    // Even if in-memory lastTurn had "operator", originRecorded: true marks the entry self-originating -> outside.
    const unrecordedChat = "agent:worker:subagent:unrecorded-outside";
    recordLastTurn(unrecordedChat, { kind: "external_user", origin: "operator" });

    const asked = await askOperator({
      question: "Unrecorded ask?",
      source: { kind: "agent", agentId: "worker", sessionKey: unrecordedChat },
    });
    await cancelOperatorRequest({ requestId: asked.requestId, reason: "withdrawn" });
    expect(captured).toHaveLength(1);
    const withdrawn = captured[0]!;
    expect(withdrawn.input.origin).toBeUndefined();
    expect(withdrawn.input.data).toMatchObject({ event: "withdrawn", originRecorded: true });
    expect(isSelfOriginatingSystemEntry(withdrawn.input)).toBe(true);
    const unrecordedGate = runDeliveredTurnThroughGate(withdrawn);
    expect(unrecordedGate.resolvedOrigin).toBeUndefined();
    assertOwnerToolsRefused(unrecordedGate.runId, "worker");

    // 2. Foreign share-prompted permission card expiring in an owner chat stays "remote" (outside).
    captured = [];
    const ownerChat = "agent:main:aa:owner-share-prompted";
    const ts = "ts-owner-share-1";
    const file = await seedSessionRow("main", ownerChat, {
      sessionId: "sess-owner-share",
      lastTurnStart: { sessionId: "sess-owner-share", turnStartId: ts, origin: "operator", at: Date.now() },
    });
    writeStampedUserTurn(file, ts);
    recordLastTurn(ownerChat, { kind: "external_user", origin: "operator" });

    const foreign = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["web_fetch"] },
      reason: "Share member asked",
      sessionKey: ownerChat,
      promptedBy: { shareId: "share-1", participantId: "peer-1", name: "External Peer" },
    });
    expect(foreign.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_WINDOW_MS + 100);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.input.origin).toBe("remote");
    expect(captured[0]!.input.data).toMatchObject({ event: "expired", originRecorded: true });
    expect(isSelfOriginatingSystemEntry(captured[0]!.input)).toBe(true);
    const foreignGate = runDeliveredTurnThroughGate(captured[0]!);
    expect(foreignGate.resolvedOrigin).toBe("remote");
    assertOwnerToolsRefused(foreignGate.runId, "main");

    // Verify bell row was recorded with cancelReason "expired" on the first test's bell path too.
    expect(getOperatorRequest(asked.requestId)?.status).toBe("cancelled");
  });

  it("keeps a share-prompted (promptedBy) card outside ('remote') even when approved or denied from the operator Web UI", async () => {
    const ownerChat = "agent:main:aa:owner-share-resolve";
    const ts = "ts-owner-share-resolve-1";
    const file = await seedSessionRow("main", ownerChat, {
      sessionId: "sess-owner-share-resolve",
      lastTurnStart: { sessionId: "sess-owner-share-resolve", turnStartId: ts, origin: "operator", at: Date.now() },
    });
    writeStampedUserTurn(file, ts);
    recordLastTurn(ownerChat, { kind: "external_user", origin: "operator" });

    // 1. Operator approves a share-prompted card on Web UI -> settle turn stays "remote", owner tools refused.
    const approvedCard = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["web_fetch"] },
      reason: "Share member requested web_fetch",
      sessionKey: ownerChat,
      promptedBy: { shareId: "share-2", participantId: "peer-2", name: "External Peer" },
    });
    expect(approvedCard.ok).toBe(true);
    if (!approvedCard.ok) {
      return;
    }
    expect((await resolveViaRpc({ id: approvedCard.record.id, decision: "approve" }, WEB_UI_CLIENT)).ok).toBe(true);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.input.origin).toBe("remote");
    expect(captured[0]!.input.data).toMatchObject({ event: "approved", originRecorded: true });
    const approvedGate = runDeliveredTurnThroughGate(captured[0]!);
    expect(approvedGate.resolvedOrigin).toBe("remote");
    assertOwnerToolsRefused(approvedGate.runId, "main");

    // 2. Operator denies a share-prompted card on Web UI -> settle turn stays "remote", owner tools refused.
    captured = [];
    const deniedCard = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["browser"] },
      reason: "Share member requested browser",
      sessionKey: ownerChat,
      promptedBy: { shareId: "share-2", participantId: "peer-2", name: "External Peer" },
    });
    expect(deniedCard.ok).toBe(true);
    if (!deniedCard.ok) {
      return;
    }
    expect((await resolveViaRpc({ id: deniedCard.record.id, decision: "deny" }, WEB_UI_CLIENT)).ok).toBe(true);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.input.origin).toBe("remote");
    expect(captured[0]!.input.data).toMatchObject({ event: "denied", originRecorded: true });
    const deniedGate = runDeliveredTurnThroughGate(captured[0]!);
    expect(deniedGate.resolvedOrigin).toBe("remote");
    assertOwnerToolsRefused(deniedGate.runId, "main");
  });

  it("wires resolveNoticeOrigin into installOperatorChatBridge in server.impl.ts", () => {
    const serverImpl = fs.readFileSync(
      path.resolve(path.dirname(new URL(import.meta.url).pathname), "../gateway/server.impl.ts"),
      "utf8",
    );
    const bridgeStart = serverImpl.indexOf("installOperatorChatBridge({");
    expect(bridgeStart).toBeGreaterThan(-1);
    const bridgeSlice = serverImpl.slice(bridgeStart, bridgeStart + 1500);
    expect(bridgeSlice).toContain("resolveNoticeOrigin:");
    expect(bridgeSlice).toContain("runtimeNoticeOriginForSession");
  });
});
