import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOperatorAskTool } from "../../agents/tools/operator/ask.js";
import {
  markInboxWritingSkillConfirmedForTests,
  resetInboxWritingGateForTests,
} from "../../agents/tools/operator/inbox-writing-gate.js";
import { createQuestionsTool } from "../../agents/tools/operator/questions.js";
import type { AppConnectionMark } from "../../apps/app-credential.js";
import { APP_REFUSED_METHODS } from "../../apps/permissions/index.js";
import { ensureOperatorCard } from "../../flowdown/runtime/operator-card.js";
import { endWorkOfGoneChats } from "../../gateway/chat-work-end.js";
import { setProcessPlayerOneAuthServiceForTest } from "../../gateway/player-one-auth-process.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "../../gateway/player-one-auth-service.js";
import { GATEWAY_CLIENT_IDS } from "../../gateway/protocol/client-info.js";
import { operatorHandlers } from "../../gateway/server-methods/operator.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import {
  clearNotificationChannelsForTests,
  createMessagingNotificationChannel,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../../notifications/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { ensureOrchestrationSchema } from "../../player-one-db/orchestration-schema.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { createProject, setSessionProjectId } from "../../projects/store.js";
import {
  isPrimaryOwnerClient,
  recordOperatorParticipation,
  shouldRecordInboundChannelParticipation,
} from "../../sidebar/operator-participation.js";
import {
  buildInboxFacetCountQuery,
  buildInboxUnreadCountQuery,
  buildInboxViewQuery,
  queryInboxView,
} from "./inbox-query.js";
import { renderHeldOperatorQuestionsSection } from "./open-questions.js";
import { answerOwnQuestionHere, updateOwnQuestion, type HeldAnswerOwnerContext } from "./own-questions.js";
import {
  askOperator,
  buildListOperatorRequestsQuery,
  clearOperatorChannelAdapters,
  dismissOperatorRequest,
  extendHeldOperatorRequestsForSession,
  getOperatorRequest,
  HELD_DUE_ROWS_SQL,
  HELD_EXTEND_SESSION_SQL,
  HELD_NEXT_DUE_SQL,
  HELD_OWN_OPEN_SQL,
  HELD_SESSION_ROWS_SQL,
  listOperatorRequests,
  listOwnHeldOperatorRequests,
  markOperatorNoticesRead,
  operatorDeadlineTimerFiresAtForTests,
  releaseDueHeldRequests,
  releaseHeldOperatorRequestsForSession,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  setOperatorPretendOrigin,
  startOperatorDeadlineTimer,
  stopOperatorDeadlineTimer,
  undoDismissOperatorRequest,
} from "./registry.js";
import { setupOperatorChannel, stopOperatorTimeoutSweep } from "./setup.js";
import { resetInboxHoldSettingsCache } from "./store.js";

const mockPretendState = vi.hoisted(() => ({
  pretendProjectIds: new Set<string>(),
}));

vi.mock("../../arc-live/pretend.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../arc-live/pretend.js")>()),
  isPretendProject: (projectId: string) => mockPretendState.pretendProjectIds.has(projectId),
}));

vi.mock("../../acp/control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({
    endSessionWork: vi.fn(),
    liveSessionKeys: () => [],
  }),
}));

vi.mock("../../seat-keys/end.js", () => ({
  endSeatKeysOfSession: vi.fn(async () => 0),
  endSeatKeysOfAgent: vi.fn(async () => 0),
}));

vi.mock("../../run-notice/cancel.js", () => ({
  cancelSessionRunNotices: vi.fn(() => 0),
}));

const CHAT_A = "agent:alpha:aa:held-chat-a";
const CHAT_SHARED_GROUP = "agent:alpha:telegram:group:-100555999";
const CHAT_PRETEND = "agent:alpha:aa:held-pretend-chat";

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

const OPERATOR_CLIENT = makeClient();

async function callRpc(
  method: keyof typeof operatorHandlers,
  params: Record<string, unknown>,
  client: GatewayClient = OPERATOR_CLIENT,
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  let result: { ok: boolean; payload: Record<string, unknown> } = { ok: false, payload: {} };
  const handler = operatorHandlers[method];
  await handler({
    req: { type: "req", id: "req-held", method, params },
    params,
    client,
    isWebchatConnect: () => true,
    respond: (ok, payload) => {
      result = { ok, payload: (payload ?? {}) as Record<string, unknown> };
    },
    context: {} as never,
  });
  return result;
}

async function callTool(
  tool: { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> },
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await tool.execute("call-1", params);
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

const WEBCHAT_OWNER_CTX: HeldAnswerOwnerContext = {
  messageChannel: "webchat",
  senderIsOwner: true,
  ownerAuthoritySource: "connection",
  primaryOperatorTurn: true,
  inputProvenanceKind: "external_user",
};

describe("held live questions: lifecycle, visibility, owner check, timers, and queries", () => {
  const sentOutbound: Array<{ channel: string; text: string; requestId: string }> = [];
  const webAlerts: Array<{ itemId?: string; level?: string }> = [];

  beforeEach(() => {
    vi.useRealTimers();
    sentOutbound.length = 0;
    webAlerts.length = 0;
    mockPretendState.pretendProjectIds.clear();
    stopOperatorDeadlineTimer();
    stopOperatorTimeoutSweep();
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(":memory:");
    setPlayerOneDbPathForTests(":memory:");
    resetInboxWritingGateForTests();
    markInboxWritingSkillConfirmedForTests(CHAT_A);
    markInboxWritingSkillConfirmedForTests(CHAT_SHARED_GROUP);
    markInboxWritingSkillConfirmedForTests(CHAT_PRETEND);
    setProcessPlayerOneAuthServiceForTest(undefined);
    resetInboxHoldSettingsCache();
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    setOperatorPretendOrigin(null);
    setOperatorConfigReader(() => ({
      channels: {
        telegram: [{ chat_id: "111222" }],
      },
      routing: {
        urgent: ["telegram", "in-app"],
        normal: ["telegram", "in-app"],
        low: ["in-app"],
      },
    }));
    setOperatorOutboundSender(async ({ channel, text, request }) => {
      sentOutbound.push({ channel, text, requestId: request.id });
      return { ok: true, messageId: `msg-${sentOutbound.length}`, conversationId: "111222" };
    });
    registerNotificationChannel(
      createWebUiNotificationChannel({
        emitAlert: (alert) => {
          webAlerts.push({ itemId: alert.itemId, level: alert.level });
        },
        hasConnectedBrowser: () => true,
      }),
    );
    registerNotificationChannel(
      createMessagingNotificationChannel(
        {
          id: "telegram",
          meta: { label: "Telegram" },
          capabilities: { reply: true },
          outbound: { sendPayload: async () => ({ channel: "telegram", messageId: "tg-1" }) },
        } as never,
        {
          getConfig: () => ({}) as never,
          send: async (params) => {
            sentOutbound.push({
              channel: "telegram",
              text: params.text ?? "",
              requestId: params.idempotencyKey ?? "",
            });
            return { ok: true, messageId: `tg-${sentOutbound.length}`, conversationId: params.to };
          },
        },
      ),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    stopOperatorDeadlineTimer();
    stopOperatorTimeoutSweep();
    setOperatorPretendOrigin(null);
    resetInboxHoldSettingsCache();
    resetInboxWritingGateForTests();
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    setProcessPlayerOneAuthServiceForTest(undefined);
  });

  it("1. held then answered in chat: hidden from all inbox reads/counts, zero notifications, settled with operator words", async () => {
    const project = createProject({ name: "Live Chat Project" });
    setSessionProjectId(CHAT_A, project.id);

    const tool = createQuestionsTool("alpha", CHAT_A, undefined, undefined, WEBCHAT_OWNER_CTX);
    const asked = await callTool(tool, {
      action: "ask",
      question: "Deploy the patch now?",
      options: ["Ship now", "Wait"],
      urgency: "urgent",
      reason: "Release window closes soon",
      hold: true,
    });
    expect(asked.ok).toBe(true);
    expect(asked.held).toBe(true);
    expect(typeof asked.heldUntil).toBe("string");
    expect(asked.reachedChannels).toEqual([]);
    const requestId = String(asked.requestId);

    // Zero notifications while held.
    expect(sentOutbound).toHaveLength(0);
    expect(webAlerts).toHaveLength(0);

    // Hidden from inboxList, inboxListAll, inboxThread, listRequests, bell, and counts.
    const inboxList = await callRpc("operator.inboxList", {
      projectId: project.id,
      view: "waiting",
      includeCounts: true,
    });
    expect(inboxList.ok).toBe(true);
    expect(inboxList.payload.requests).toEqual([]);
    expect((inboxList.payload.counts as { total: number; unread: number }).total).toBe(0);
    expect((inboxList.payload.counts as { total: number; unread: number }).unread).toBe(0);

    const inboxListAll = await callRpc("operator.inboxListAll", { view: "waiting", includeCounts: true });
    expect(inboxListAll.ok).toBe(true);
    expect(inboxListAll.payload.requests).toEqual([]);
    expect((inboxListAll.payload.counts as { total: number; unread: number }).total).toBe(0);

    const bell = queryInboxView({ view: "bell", includeCounts: true });
    expect(bell.requests).toEqual([]);
    expect(bell.counts?.total).toBe(0);
    expect(bell.counts?.unread).toBe(0);

    expect(listOperatorRequests({ status: "pending" })).toEqual([]);
    const thread = await callRpc("operator.inboxThread", { id: requestId, projectId: project.id });
    expect(thread.ok).toBe(false);
    expect(thread.payload.error).toBe("not_found");

    // Marking unread while held is skipped.
    expect(markOperatorNoticesRead([requestId], { unread: true })).toEqual({ marked: 0, skipped: [requestId] });

    // Updating a held question keeps it hidden and unread=false.
    const updated = updateOwnQuestion({
      requestId,
      sessionKey: CHAT_A,
      question: "Deploy the hotfix now?",
    });
    expect(updated.ok).toBe(true);
    expect(getOperatorRequest(requestId)?.unread).toBeUndefined();
    expect(getOperatorRequest(requestId)?.heldUntil).toBeTruthy();

    // Operator replies in that chat -> participation recorded after createdAt.
    const reqBefore = getOperatorRequest(requestId)!;
    await recordOperatorParticipation({
      sessionKey: CHAT_A,
      agentId: "alpha",
      activityAtMs: Date.parse(reqBefore.createdAt) + 5_000,
    });

    const settled = await callTool(tool, {
      action: "answered_here",
      requestId,
      answer: "Ship now",
    });
    expect(settled.ok).toBe(true);
    expect(settled.status).toBe("answered");
    expect(settled.answer).toBe("Ship now");

    const rowAfter = getOperatorRequest(requestId)!;
    expect(rowAfter.status).toBe("answered");
    expect(rowAfter.answer).toBe("Ship now");
    expect(rowAfter.heldUntil).toBeUndefined();
    expect(rowAfter.unread).toBeUndefined();

    // Still zero notifications ever sent.
    expect(sentOutbound).toHaveLength(0);
    expect(webAlerts).toHaveLength(0);

    // operator_ask with hold: true also files held and returns immediately without polling.
    const askTool = createOperatorAskTool("alpha", CHAT_A);
    const askRes = await callTool(askTool, {
      question: "Run smoke checks too?",
      hold: true,
    });
    expect(askRes.status).toBe("held");
    expect(askRes.held).toBe(true);
    expect(typeof askRes.heldUntil).toBe("string");
    expect(listOperatorRequests({ status: "pending" })).toEqual([]);
  });

  it("2. held then timeout: releases as unread into inbox and routes notification by urgency", async () => {
    vi.useFakeTimers();
    const baseMs = Date.parse("2026-12-15T12:00:00.000Z");
    vi.setSystemTime(baseMs);
    ensureOperatorCard();

    const project = createProject({ name: "Timeout Release Project" });
    setSessionProjectId(CHAT_A, project.id);

    startOperatorDeadlineTimer();

    const asked = await askOperator({
      question: "Approve budget increase?",
      context: "Needed before vendor cutoff.",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
      urgency: "urgent",
      reason: "Vendor cutoff in 30 minutes",
      hold: true,
    });
    expect(asked.heldUntil).toBe("2026-12-15T12:10:00.000Z");
    expect(sentOutbound).toHaveLength(0);
    expect(webAlerts).toHaveLength(0);
    expect(queryInboxView({ view: "waiting", includeCounts: true }).requests).toEqual([]);

    // Timer is armed for heldUntil (+ slack).
    const nextFire = operatorDeadlineTimerFiresAtForTests();
    expect(nextFire).not.toBeNull();
    expect(nextFire!).toBeGreaterThanOrEqual(Date.parse(asked.heldUntil!));

    // Advance past 10 minutes; timer fires and releases entry as unread + notifies by urgency.
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 200);

    const released = getOperatorRequest(asked.requestId)!;
    expect(released.status).toBe("pending");
    expect(released.heldUntil).toBeUndefined();
    expect(released.unread).toBe(true);

    const waiting = await callRpc("operator.inboxList", {
      projectId: project.id,
      view: "waiting",
      includeCounts: true,
    });
    expect(waiting.ok).toBe(true);
    const rows = waiting.payload.requests as Array<{ id: string; unread: boolean }>;
    expect(rows.map((r) => r.id)).toEqual([asked.requestId]);
    expect(rows[0]?.unread).toBe(true);
    expect((waiting.payload.counts as { unread: number }).unread).toBe(1);

    // Notification routed by urgency (in-app alert + telegram/configured channel).
    expect(webAlerts.some((a) => a.itemId === asked.requestId && a.level === "urgent")).toBe(true);
  });

  it("3. operator messages push out heldUntil up to inboxHoldMaxMinutes; getConfig/setConfig manage defaults and validation", async () => {
    vi.useFakeTimers();
    const baseMs = Date.parse("2026-12-15T12:00:00.000Z");
    vi.setSystemTime(baseMs);
    ensureOperatorCard();

    // Defaults are 10 and 60 minutes.
    const cfg0 = await callRpc("operator.getConfig", {});
    expect(cfg0.ok).toBe(true);
    expect(cfg0.payload.inboxHoldMinutes).toBe(10);
    expect(cfg0.payload.inboxHoldMaxMinutes).toBe(60);

    // Invalid configs are refused cleanly.
    expect((await callRpc("operator.setConfig", { inboxHoldMinutes: 0 })).ok).toBe(false);
    expect((await callRpc("operator.setConfig", { inboxHoldMinutes: 1.5 })).ok).toBe(false);
    expect((await callRpc("operator.setConfig", { inboxHoldMinutes: 2000 })).ok).toBe(false);
    expect((await callRpc("operator.setConfig", { inboxHoldMinutes: 30, inboxHoldMaxMinutes: 20 })).ok).toBe(false);

    // Valid update persists and merges omitted fields.
    const cfg1 = await callRpc("operator.setConfig", { inboxHoldMinutes: 15, inboxHoldMaxMinutes: 30 });
    expect(cfg1.ok).toBe(true);
    expect(cfg1.payload.inboxHoldMinutes).toBe(15);
    expect(cfg1.payload.inboxHoldMaxMinutes).toBe(30);

    const cfg2 = await callRpc("operator.setConfig", { inboxHoldMinutes: 10 });
    expect(cfg2.ok).toBe(true);
    expect(cfg2.payload.inboxHoldMinutes).toBe(10);
    expect(cfg2.payload.inboxHoldMaxMinutes).toBe(30);

    const asked = await askOperator({
      question: "Continue with rollout?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
      hold: true,
    });
    expect(asked.heldUntil).toBe("2026-12-15T12:10:00.000Z");

    // Operator writes at +8 min -> extends to +18 min.
    await recordOperatorParticipation({
      sessionKey: CHAT_A,
      agentId: "alpha",
      activityAtMs: baseMs + 8 * 60_000,
    });
    expect(getOperatorRequest(asked.requestId)?.heldUntil).toBe("2026-12-15T12:18:00.000Z");

    // Operator writes at +25 min -> capped at createdAt + 30 min (12:30:00.000Z), not 12:35.
    await recordOperatorParticipation({
      sessionKey: CHAT_A,
      agentId: "alpha",
      activityAtMs: baseMs + 25 * 60_000,
    });
    expect(getOperatorRequest(asked.requestId)?.heldUntil).toBe("2026-12-15T12:30:00.000Z");

    // Further writes past the cap never push beyond 12:30:00.000Z.
    const res = extendHeldOperatorRequestsForSession(CHAT_A, baseMs + 40 * 60_000);
    expect(res.extended).toBe(0);
    expect(getOperatorRequest(asked.requestId)?.heldUntil).toBe("2026-12-15T12:30:00.000Z");

    // Releasing at 12:30 releases it.
    const released = await releaseDueHeldRequests("2026-12-15T12:30:00.000Z");
    expect(released.released).toBe(1);
    expect(getOperatorRequest(asked.requestId)?.heldUntil).toBeUndefined();
    expect(getOperatorRequest(asked.requestId)?.unread).toBe(true);
  });

  it("4. two open held questions in one chat: turn-context reminder lists both and each settles separately", async () => {
    const q1 = await askOperator({
      question: "Use blue or green theme?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
      hold: true,
    });
    const q2 = await askOperator({
      question: "Enable audit logging?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
      hold: true,
    });

    const reminderBefore = renderHeldOperatorQuestionsSection(CHAT_A);
    expect(reminderBefore).toContain(q1.requestId);
    expect(reminderBefore).toContain("Use blue or green theme?");
    expect(reminderBefore).toContain(q2.requestId);
    expect(reminderBefore).toContain("Enable audit logging?");
    expect(reminderBefore).toContain("answered_here");
    expect(renderHeldOperatorQuestionsSection("agent:other:aa:empty")).toBe("");

    await recordOperatorParticipation({
      sessionKey: CHAT_A,
      agentId: "alpha",
      activityAtMs: Date.now() + 5_000,
    });

    const tool = createQuestionsTool("alpha", CHAT_A, undefined, undefined, WEBCHAT_OWNER_CTX);
    const settle1 = await callTool(tool, { action: "answered_here", requestId: q1.requestId, answer: "Green" });
    expect(settle1.ok).toBe(true);

    // q1 leaves the reminder; q2 stays held and listed.
    const reminderMid = renderHeldOperatorQuestionsSection(CHAT_A);
    expect(reminderMid).not.toContain(q1.requestId);
    expect(reminderMid).toContain(q2.requestId);
    expect(listOwnHeldOperatorRequests(CHAT_A).map((r) => r.id)).toEqual([q2.requestId]);

    const settle2 = await callTool(tool, { action: "answered_here", requestId: q2.requestId, answer: "Yes" });
    expect(settle2.ok).toBe(true);
    expect(renderHeldOperatorQuestionsSection(CHAT_A)).toBe("");
    expect(getOperatorRequest(q1.requestId)?.answer).toBe("Green");
    expect(getOperatorRequest(q2.requestId)?.answer).toBe("Yes");
  });

  it("5. non-owner, cron-on-channel after participation, co-admin after primary participation, email, and telephony cannot settle a held entry", async () => {
    const asked = await askOperator({
      question: "Approve partner contract?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_SHARED_GROUP },
      hold: true,
    });
    const createdMs = Date.parse(getOperatorRequest(asked.requestId)!.createdAt);

    // 5a. Non-owner participant in shared Telegram group (before any operator reply).
    const nonOwnerAttempt = await answerOwnQuestionHere({
      requestId: asked.requestId,
      sessionKey: CHAT_SHARED_GROUP,
      answer: "Yes, approved",
      ownerContext: {
        messageChannel: "telegram",
        senderIsOwner: false,
        ownerAuthoritySource: "none",
        primaryOperatorTurn: false,
      },
    });
    expect(nonOwnerAttempt.ok).toBe(false);
    expect(!nonOwnerAttempt.ok && nonOwnerAttempt.error).toBe("owner_only");
    expect(getOperatorRequest(asked.requestId)?.status).toBe("pending");
    expect(getOperatorRequest(asked.requestId)?.heldUntil).toBeTruthy();

    // 5b. Unstamped caller (no ownerContext) fails closed.
    const unstamped = await answerOwnQuestionHere({
      requestId: asked.requestId,
      sessionKey: CHAT_SHARED_GROUP,
      answer: "Yes",
    });
    expect(unstamped.ok).toBe(false);
    expect(!unstamped.ok && unstamped.error).toBe("owner_only");

    // 5c. Same-turn / pre-participation attempt is refused even on a primary-owner turn.
    const beforeParticipation = await answerOwnQuestionHere({
      requestId: asked.requestId,
      sessionKey: CHAT_SHARED_GROUP,
      answer: "Yes",
      ownerContext: {
        messageChannel: "webchat",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        primaryOperatorTurn: true,
        inputProvenanceKind: "external_user",
      },
    });
    expect(beforeParticipation.ok).toBe(false);
    expect(!beforeParticipation.ok && beforeParticipation.error).toBe("owner_only");

    // Establish a distinct primary owner vs co-admin via the auth service.
    const primaryOwnerUser: PlayerOneAuthUser = {
      id: "user-primary-owner",
      username: "primary-owner",
      role: "admin",
      createdAt: "2026-01-01T00:00:00.000Z",
      isSeedUser: true,
    };
    const coAdminUser: PlayerOneAuthUser = {
      id: "user-co-admin",
      username: "co-admin",
      role: "admin",
      createdAt: "2026-01-02T00:00:00.000Z",
      isSeedUser: false,
    };
    const authById = new Map<string, PlayerOneAuthUser>([
      [primaryOwnerUser.id, primaryOwnerUser],
      [coAdminUser.id, coAdminUser],
    ]);
    setProcessPlayerOneAuthServiceForTest({
      getUser: (id: string) => authById.get(id) ?? null,
      getUserByDeviceId: () => null,
      listUsers: () => [primaryOwnerUser, coAdminUser],
    } as unknown as PlayerOneAuthService);

    const primaryOwnerClient = makeClient({
      internal: {
        platformToken: { subject: primaryOwnerUser.id, deviceId: "dev-primary" } as never,
      },
    } as Partial<GatewayClient>);
    const coAdminClient = makeClient({
      internal: {
        platformToken: { subject: coAdminUser.id, deviceId: "dev-coadmin" } as never,
      },
    } as Partial<GatewayClient>);

    // Primary operator writes in the shared chat ("busy, later") -> records participation >= createdAt.
    await recordOperatorParticipation({
      sessionKey: CHAT_SHARED_GROUP,
      agentId: "alpha",
      client: primaryOwnerClient,
      activityAtMs: createdMs + 5_000,
    });
    expect(isPrimaryOwnerClient(primaryOwnerClient)).toBe(true);
    expect(isPrimaryOwnerClient(coAdminClient)).toBe(false);
    expect(isPrimaryOwnerClient(null)).toBe(false);

    // 5d. Owner cron-event turn on a Telegram delivery route AFTER primary participation is recorded:
    //     Provider is "cron-event" and provenance is "internal_system", so it never marks primaryOperatorTurn.
    expect(
      shouldRecordInboundChannelParticipation({
        sessionKey: CHAT_SHARED_GROUP,
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        channel: "cron-event",
        provenanceKind: "internal_system",
      }),
    ).toBe(false);
    const cronAfterParticipation = await answerOwnQuestionHere({
      requestId: asked.requestId,
      sessionKey: CHAT_SHARED_GROUP,
      answer: "Cron guessed yes",
      ownerContext: {
        messageChannel: "telegram",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        primaryOperatorTurn: false,
        inputProvenanceKind: "internal_system",
      },
    });
    expect(cronAfterParticipation.ok).toBe(false);
    expect(!cronAfterParticipation.ok && cronAfterParticipation.error).toBe("owner_only");

    // 5e. Co-admin connection on webchat AFTER primary operator has written since the ask:
    //     has operator.admin ("connection") and external_user provenance, but isPrimaryOwnerClient is false.
    await recordOperatorParticipation({
      sessionKey: CHAT_SHARED_GROUP,
      agentId: "alpha",
      client: coAdminClient,
      activityAtMs: createdMs + 8_000,
    });
    const coAdminAttempt = await answerOwnQuestionHere({
      requestId: asked.requestId,
      sessionKey: CHAT_SHARED_GROUP,
      answer: "Co-admin says yes",
      ownerContext: {
        messageChannel: "webchat",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        primaryOperatorTurn: isPrimaryOwnerClient(coAdminClient),
        inputProvenanceKind: "external_user",
      },
    });
    expect(coAdminAttempt.ok).toBe(false);
    expect(!coAdminAttempt.ok && coAdminAttempt.error).toBe("owner_only");

    // 5f. Subsequent non-owner reply in the same shared group is still refused.
    const laterNonOwner = await answerOwnQuestionHere({
      requestId: asked.requestId,
      sessionKey: CHAT_SHARED_GROUP,
      answer: "Actually cancel it",
      ownerContext: {
        messageChannel: "telegram",
        senderIsOwner: false,
        ownerAuthoritySource: "session-stamp",
        primaryOperatorTurn: false,
      },
    });
    expect(laterNonOwner.ok).toBe(false);
    expect(!laterNonOwner.ok && laterNonOwner.error).toBe("owner_only");

    // 5g. Inbound email never settles a held question even with owner flags.
    const emailAttempt = await answerOwnQuestionHere({
      requestId: asked.requestId,
      sessionKey: CHAT_SHARED_GROUP,
      answer: "Approved by email",
      ownerContext: {
        messageChannel: "email",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        primaryOperatorTurn: true,
      },
    });
    expect(emailAttempt.ok).toBe(false);
    expect(!emailAttempt.ok && emailAttempt.error).toBe("owner_only");

    // 5h. Telephony call never settles a held question.
    const telephonyAttempt = await answerOwnQuestionHere({
      requestId: asked.requestId,
      sessionKey: CHAT_SHARED_GROUP,
      answer: "Approved by phone",
      ownerContext: {
        messageChannel: "webchat",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        primaryOperatorTurn: true,
        telephonyTurn: true,
      },
    });
    expect(telephonyAttempt.ok).toBe(false);
    expect(!telephonyAttempt.ok && telephonyAttempt.error).toBe("owner_only");

    // 5i. Delegated authority (not owner's own turn) is refused.
    const delegatedAttempt = await answerOwnQuestionHere({
      requestId: asked.requestId,
      sessionKey: CHAT_SHARED_GROUP,
      answer: "Delegated yes",
      ownerContext: {
        messageChannel: "webchat",
        senderIsOwner: true,
        ownerAuthoritySource: "delegated",
        primaryOperatorTurn: true,
      },
    });
    expect(delegatedAttempt.ok).toBe(false);
    expect(!delegatedAttempt.ok && delegatedAttempt.error).toBe("owner_only");

    // 5j. Primary operator's own verified turn in the shared group succeeds.
    const ownerAttempt = await answerOwnQuestionHere({
      requestId: asked.requestId,
      sessionKey: CHAT_SHARED_GROUP,
      answer: "Approved with cap",
      ownerContext: {
        messageChannel: "telegram",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        primaryOperatorTurn: true,
      },
    });
    expect(ownerAttempt.ok).toBe(true);
    expect(getOperatorRequest(asked.requestId)?.status).toBe("answered");
    expect(getOperatorRequest(asked.requestId)?.answer).toBe("Approved with cap");
  });

  it("6. restart during hold: boot sweep releases due held rows and preserves future held rows", async () => {
    vi.useFakeTimers();
    const baseMs = Date.parse("2026-12-15T12:00:00.000Z");
    vi.setSystemTime(baseMs);
    ensureOperatorCard();

    const dueAsk = await askOperator({
      question: "Due across restart?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
      hold: true,
    });
    // Advance 5 minutes and file a second held question due at 12:15.
    vi.setSystemTime(baseMs + 5 * 60_000);
    const futureAsk = await askOperator({
      question: "Still held after restart?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
      hold: true,
    });

    // Simulate process down across 12:10, rebooting at 12:12.
    stopOperatorDeadlineTimer();
    vi.setSystemTime(baseMs + 12 * 60_000);

    startOperatorDeadlineTimer();
    await vi.advanceTimersByTimeAsync(10);

    // dueAsk (12:10 <= 12:12) was released on boot; futureAsk (12:15 > 12:12) stays held.
    expect(getOperatorRequest(dueAsk.requestId)?.heldUntil).toBeUndefined();
    expect(getOperatorRequest(dueAsk.requestId)?.unread).toBe(true);
    expect(getOperatorRequest(futureAsk.requestId)?.heldUntil).toBe("2026-12-15T12:15:00.000Z");
    expect(getOperatorRequest(futureAsk.requestId)?.unread).toBeUndefined();

    // Timer is re-armed for futureAsk (12:15).
    const nextFire = operatorDeadlineTimerFiresAtForTests();
    expect(nextFire).not.toBeNull();
    expect(nextFire!).toBeGreaterThanOrEqual(Date.parse("2026-12-15T12:15:00.000Z"));
  });

  it("7. session ended releases held entries at once across session_end hook and gone-chat teardown", async () => {
    ensureOperatorCard();

    // 7a. session_end hook (auto-reply rollover) registered by setupOperatorChannel.
    const hooks = new Map<string, Array<(event: unknown, ctx?: unknown) => Promise<void> | void>>();
    setupOperatorChannel({
      id: "operator-channel-test",
      name: "operator-channel-test",
      source: "test",
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      on: (name: string, fn: (event: unknown, ctx?: unknown) => Promise<void> | void) => {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
      },
    } as never);

    const qHook = await askOperator({
      question: "Released on session_end?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
      hold: true,
    });
    expect(getOperatorRequest(qHook.requestId)?.heldUntil).toBeTruthy();

    const sessionEndHandlers = hooks.get("session_end") ?? [];
    expect(sessionEndHandlers.length).toBeGreaterThan(0);
    for (const handler of sessionEndHandlers) {
      await handler({}, { sessionKey: CHAT_A });
    }
    expect(getOperatorRequest(qHook.requestId)?.heldUntil).toBeUndefined();
    expect(getOperatorRequest(qHook.requestId)?.unread).toBe(true);

    // 7b. endWorkOfGoneChats (trash.move / agent removal).
    const chatTrashed = "agent:alpha:aa:held-trashed";
    const qTrash = await askOperator({
      question: "Released when trashed?",
      source: { kind: "agent", agentId: "alpha", sessionKey: chatTrashed },
      hold: true,
    });
    expect(getOperatorRequest(qTrash.requestId)?.heldUntil).toBeTruthy();

    await endWorkOfGoneChats([chatTrashed], "trashed");
    expect(getOperatorRequest(qTrash.requestId)?.heldUntil).toBeUndefined();
    expect(getOperatorRequest(qTrash.requestId)?.unread).toBe(true);

    // 7c. Direct releaseHeldOperatorRequestsForSession (called by sessions.delete and session-reset-service).
    const chatDeleted = "agent:alpha:aa:held-deleted";
    const qDel = await askOperator({
      question: "Released on delete/reset?",
      source: { kind: "agent", agentId: "alpha", sessionKey: chatDeleted },
      hold: true,
    });
    const rel = await releaseHeldOperatorRequestsForSession(chatDeleted);
    expect(rel.released).toBe(1);
    expect(getOperatorRequest(qDel.requestId)?.heldUntil).toBeUndefined();
    expect(getOperatorRequest(qDel.requestId)?.unread).toBe(true);
  });

  it("8. pretend projects hold and release within their own project; downloaded apps remain refused", async () => {
    const pretendProject = createProject({ name: "Sandbox Preview" });
    mockPretendState.pretendProjectIds.add(pretendProject.id);
    setSessionProjectId(CHAT_PRETEND, pretendProject.id);
    setOperatorPretendOrigin((source) => source.kind === "agent" && source.sessionKey === CHAT_PRETEND);

    const asked = await askOperator({
      question: "Pretend live question?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_PRETEND },
      urgency: "urgent",
      reason: "Urgent in pretend project",
      hold: true,
    });
    expect(getOperatorRequest(asked.requestId)?.pretend).toBe(true);
    expect(getOperatorRequest(asked.requestId)?.heldUntil).toBeTruthy();

    // Hidden from both pretend project inboxList and instance-wide inboxListAll while held.
    const pretendBefore = await callRpc("operator.inboxList", {
      projectId: pretendProject.id,
      view: "waiting",
      includeCounts: true,
    });
    expect(pretendBefore.ok).toBe(true);
    expect(pretendBefore.payload.requests).toEqual([]);

    const allBefore = await callRpc("operator.inboxListAll", { view: "waiting" });
    expect(allBefore.payload.requests).toEqual([]);

    // Release on timeout -> appears unread in pretend project, never in inboxListAll, zero external sends.
    const rel = await releaseDueHeldRequests(new Date(Date.parse(asked.heldUntil!) + 1_000).toISOString());
    expect(rel.released).toBe(1);
    expect(sentOutbound).toHaveLength(0);

    const pretendAfter = await callRpc("operator.inboxList", {
      projectId: pretendProject.id,
      view: "waiting",
      includeCounts: true,
    });
    const pretendRows = pretendAfter.payload.requests as Array<{ id: string; unread: boolean }>;
    expect(pretendRows.map((r) => r.id)).toEqual([asked.requestId]);
    expect(pretendRows[0]?.unread).toBe(true);

    const allAfter = await callRpc("operator.inboxListAll", { view: "waiting" });
    expect(allAfter.payload.requests).toEqual([]);

    // Downloaded / non-owner apps stay refused on operator inbox reads and setConfig.
    const downloadedApp = {
      source: "downloaded",
      name: "ext-app",
      title: "External App",
      scopeProjectId: pretendProject.id,
      credential: `appcred_${"e".repeat(32)}`, // secret-scan-ok -- test fixture
    } as unknown as AppConnectionMark;
    const downloadedClient = makeClient({ internal: { app: downloadedApp } } as Partial<GatewayClient>);
    expect(APP_REFUSED_METHODS.has("operator.setConfig")).toBe(true);
    const refusedList = await callRpc(
      "operator.inboxList",
      { projectId: pretendProject.id, view: "waiting" },
      downloadedClient,
    );
    expect(refusedList.ok).toBe(false);
    expect(refusedList.payload.error).toBe("operator_only");
    const refusedAll = await callRpc("operator.inboxListAll", { view: "waiting" }, downloadedClient);
    expect(refusedAll.ok).toBe(false);
    expect(refusedAll.payload.error).toBe("operator_only");
  });

  it("9. EXPLAIN QUERY PLAN: sweep, extend, reminder, and hidden-from-reads filters use indexes with zero SCAN", () => {
    ensureOperatorCard();
    const db = getOrchestrationDb();
    const explain = (sql: string, params: unknown[] = []): string =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as Array<{ detail: string }>)
        .map((r) => r.detail)
        .join("\n");

    const nowIso = "2026-12-15T12:15:00.000Z";
    const heldQueries: Array<[string, string, unknown[]]> = [
      ["HELD_NEXT_DUE_SQL", HELD_NEXT_DUE_SQL, []],
      ["HELD_DUE_ROWS_SQL", HELD_DUE_ROWS_SQL, [nowIso]],
      ["HELD_OWN_OPEN_SQL", HELD_OWN_OPEN_SQL, []],
      ["HELD_SESSION_ROWS_SQL", HELD_SESSION_ROWS_SQL, [CHAT_A, CHAT_A]],
      ["HELD_EXTEND_SESSION_SQL", HELD_EXTEND_SESSION_SQL, [nowIso, 3_600_000, nowIso, 3_600_000, CHAT_A, CHAT_A]],
    ];
    for (const [label, sql, params] of heldQueries) {
      const plan = explain(sql, params);
      expect(plan, `${label} must not SCAN:\n${plan}`).not.toMatch(/\bSCAN\b/i);
      expect(plan, `${label} must use idx_operator_requests_held:\n${plan}`).toMatch(
        /USING (?:COVERING )?INDEX idx_operator_requests_held/i,
      );
    }

    const project = createProject({ name: "Explain Project" });
    const readQueries: Array<[string, { sql: string; params: unknown[] }]> = [
      ["inbox waiting all", buildInboxViewQuery({ view: "waiting" }, nowIso)],
      ["inbox waiting project", buildInboxViewQuery({ view: "waiting", projectId: project.id }, nowIso)],
      ["inbox bell all", buildInboxViewQuery({ view: "bell" }, nowIso)],
      ["inbox needs-you", buildInboxViewQuery({ view: "needs-you" }, nowIso)],
      ["inbox alerts-waiting", buildInboxViewQuery({ view: "alerts-waiting" }, nowIso)],
      ["inbox unread count all", buildInboxUnreadCountQuery({ view: "waiting", nowIso })],
      ["inbox unread count project", buildInboxUnreadCountQuery({ view: "waiting", projectId: project.id, nowIso })],
      [
        "inbox facet counts",
        buildInboxFacetCountQuery({ view: "waiting", facetTags: ["kind:question", "kind:notice"], nowIso }),
      ],
      ["listOperatorRequests pending", buildListOperatorRequestsQuery({ status: "pending" }, nowIso)],
      ["listOperatorRequests unreadNotices", buildListOperatorRequestsQuery({ unreadNotices: true }, nowIso)],
    ];
    for (const [label, built] of readQueries) {
      const plan = explain(built.sql, built.params);
      expect(plan, `${label} must not full-table SCAN operator_requests:\n${plan}`).not.toMatch(
        /\bSCAN (?:TABLE )?operator_requests\s*$/im,
      );
      expect(plan, `${label} must not full-table SCAN operator_request_tags:\n${plan}`).not.toMatch(
        /\bSCAN (?:TABLE )?operator_request_tags\s*$/im,
      );
    }
    const unreadAllPlan = explain(
      buildInboxUnreadCountQuery({ view: "waiting", nowIso }).sql,
      buildInboxUnreadCountQuery({ view: "waiting", nowIso }).params,
    );
    expect(unreadAllPlan).toMatch(/USING (?:COVERING )?INDEX idx_operator_requests_unread_notices/i);
  });

  it("10. additive schema migration upgrades legacy operator_requests and operator_channel_routing cleanly", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const legacy = new DatabaseSync(":memory:");
    try {
      legacy.exec(`
        CREATE TABLE operator_requests (
          id TEXT PRIMARY KEY,
          token TEXT NOT NULL UNIQUE,
          question TEXT NOT NULL,
          context TEXT,
          source TEXT NOT NULL,
          urgency TEXT NOT NULL DEFAULT 'normal',
          channels TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'pending',
          createdAt TEXT NOT NULL,
          deadline TEXT
        );
        CREATE TABLE operator_channel_routing (
          contactId TEXT PRIMARY KEY,
          routing TEXT NOT NULL,
          migratedAt TEXT NOT NULL,
          updatedAt TEXT NOT NULL
        );
        INSERT INTO operator_requests (id, token, question, source, createdAt)
        VALUES ('legacy-1', 'tok-1', 'Old question?', '{"kind":"agent","agentId":"main"}', '2026-12-01T00:00:00.000Z');
      `);

      ensureOrchestrationSchema(legacy);
      // Idempotent second pass.
      ensureOrchestrationSchema(legacy);

      const reqCols = (legacy.prepare("PRAGMA table_info(operator_requests)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(reqCols).toContain("heldUntil");

      const routingCols = (
        legacy.prepare("PRAGMA table_info(operator_channel_routing)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(routingCols).toContain("inboxHoldMinutes");
      expect(routingCols).toContain("inboxHoldMaxMinutes");

      const idx = legacy
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_operator_requests_held'")
        .get() as { sql?: string } | undefined;
      expect(idx?.sql).toMatch(/WHERE heldUntil IS NOT NULL/i);

      const row = legacy.prepare("SELECT heldUntil FROM operator_requests WHERE id = 'legacy-1'").get() as {
        heldUntil: string | null;
      };
      expect(row.heldUntil).toBeNull();
    } finally {
      legacy.close();
    }
  });

  it("11. dismissing a held entry by id and undoing restores it as a visible unread entry with no notification", async () => {
    ensureOperatorCard();
    const project = createProject({ name: "Undo Held Project" });
    setSessionProjectId(CHAT_A, project.id);

    const asked = await askOperator({
      question: "Keep the staging deploy?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
      urgency: "urgent",
      reason: "Staging window",
      hold: true,
    });
    expect(getOperatorRequest(asked.requestId)?.heldUntil).toBeTruthy();
    expect(getOperatorRequest(asked.requestId)?.unread).toBeUndefined();
    expect(sentOutbound).toHaveLength(0);
    expect(webAlerts).toHaveLength(0);

    // Dismiss by id with an active Undo window clears the hold.
    const dismissed = await dismissOperatorRequest({
      requestId: asked.requestId,
      via: "in-app",
      undoWindowMs: 10_000,
    });
    expect(dismissed.ok).toBe(true);
    expect(getOperatorRequest(asked.requestId)?.status).toBe("dismissed");
    expect(getOperatorRequest(asked.requestId)?.heldUntil).toBeUndefined();

    // Undo restores it as a normal visible pending entry, unread, with no notification.
    const undone = await undoDismissOperatorRequest({ requestId: asked.requestId });
    expect(undone.ok).toBe(true);
    const restored = getOperatorRequest(asked.requestId)!;
    expect(restored.status).toBe("pending");
    expect(restored.heldUntil).toBeUndefined();
    expect(restored.unread).toBe(true);
    expect(restored.readAt).toBeUndefined();

    const waiting = await callRpc("operator.inboxList", {
      projectId: project.id,
      view: "waiting",
      includeCounts: true,
    });
    expect(waiting.ok).toBe(true);
    const rows = waiting.payload.requests as Array<{ id: string; unread: boolean }>;
    expect(rows.map((r) => r.id)).toEqual([asked.requestId]);
    expect(rows[0]?.unread).toBe(true);
    expect((waiting.payload.counts as { unread: number }).unread).toBe(1);

    // No notification was sent on dismiss or undo (the operator has just seen it).
    expect(sentOutbound).toHaveLength(0);
    expect(webAlerts).toHaveLength(0);
  });
});
