import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  markInboxWritingSkillConfirmedForTests,
  resetInboxWritingGateForTests,
} from "../../agents/tools/operator/inbox-writing-gate.js";
import { createQuestionsTool } from "../../agents/tools/operator/questions.js";
import type { AppConnectionMark } from "../../apps/app-credential.js";
import { appProjectScope, type AppProjectLookup } from "../../apps/permissions/index.js";
import { RESERVED_ICONS } from "../../canon/a2ui-chat-catalogue.mjs";
import { createContact, MAIN_LIST_ID } from "../../flowdown/runtime/contacts.js";
import { appProjectLookup } from "../../gateway/app-project-lookup.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../../gateway/protocol/client-info.js";
import { operatorHandlers } from "../../gateway/server-methods/operator.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import {
  clearNotificationChannelsForTests,
  createMessagingNotificationChannel,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../../notifications/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { createProject, setSessionProjectId } from "../../projects/store.js";
import type { InboxBodyCardSnapshot } from "./card-lifting.js";
import { operatorOptionButtons } from "./choices.js";
import { buildInboxUnreadCountQuery, queryInboxView } from "./inbox-query.js";
import { updateOwnQuestion } from "./own-questions.js";
import {
  askOperator,
  buildListOperatorRequestsQuery,
  cancelOperatorRequest,
  clearOperatorChannelAdapters,
  closeOperatorRequest,
  dismissOperatorRequest,
  getOperatorRequest,
  listOperatorRequests,
  markOperatorNoticesRead,
  noteOperatorBodyCardUpdated,
  notifyOperator,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
  timeoutPastDeadline,
} from "./registry.js";
import { installOperatorChatBridge } from "./request-entries.js";

const CHAT_A = "agent:alpha:aa:s2c-chat-a";
const CHAT_PRETEND = "agent:alpha:aa:s2c-pretend-chat";
const CARD_LIFT_ID = "ui_aaaaaaaaaaaaaaaaaaaa";
const CARD_COMPILED_ID = "ui_bbbbbbbbbbbbbbbbbbbb";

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
const AGENT_TOOL_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.write"],
    client: {
      id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
      mode: "backend",
      displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME,
      version: "1.0.0",
      platform: "linux",
    },
  },
} as Partial<GatewayClient>);

async function callRpc(
  method: keyof typeof operatorHandlers,
  params: Record<string, unknown>,
  client: GatewayClient = OPERATOR_CLIENT,
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  let result: { ok: boolean; payload: Record<string, unknown> } = { ok: false, payload: {} };
  const handler = operatorHandlers[method];
  await handler({
    req: { type: "req", id: "req-s2c", method, params },
    params,
    client,
    isWebchatConnect: () => false,
    respond: (ok, payload) => {
      result = { ok, payload: (payload ?? {}) as Record<string, unknown> };
    },
    context: {} as never,
  });
  return result;
}

let cardsById: Map<string, InboxBodyCardSnapshot>;
let uninstallBridge: (() => void) | undefined;

describe("unified inbox step 2c: Part A read/unread lifecycle and reads", () => {
  beforeEach(() => {
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(":memory:");
    setPlayerOneDbPathForTests(":memory:");
    resetInboxWritingGateForTests();
    markInboxWritingSkillConfirmedForTests(CHAT_A);
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    setOperatorConfigReader(() => ({ channels: {}, routing: {} }));
    setOperatorOutboundSender(async () => ({ ok: true }));
    registerNotificationChannel(
      createWebUiNotificationChannel({ emitAlert: () => undefined, hasConnectedBrowser: () => false }),
    );
    cardsById = new Map();
    uninstallBridge = installOperatorChatBridge({
      deliverTurn: async () => true,
      appendPassive: async () => undefined,
      chatTitle: () => undefined,
      getBodyCard: (uiId) => cardsById.get(uiId) ?? null,
    });
  });

  afterEach(() => {
    uninstallBridge?.();
    uninstallBridge = undefined;
    stopOperatorDeadlineTimer();
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    resetInboxWritingGateForTests();
    closeOrchestrationDb();
    closePlayerOneDb();
  });

  it("starts every new primary-operator question unread, never sets unread for another contact, and keeps legacy NULL rows read", async () => {
    const project = createProject({ name: "S2C Read Project" });
    setSessionProjectId(CHAT_A, project.id);

    const otherContact = createContact({
      listId: MAIN_LIST_ID,
      kind: "customer",
      displayName: "External Colleague",
    });

    // Primary operator question starts unread
    const asked = await askOperator({
      question: "Approve deployment?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
      options: ["Ship", "Hold"],
    });
    // Non-primary recipient question never sets noticeUnread
    const otherAsked = await askOperator({
      question: "Confirm schedule?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
      recipientContactId: otherContact.id,
      recipientDisplayName: otherContact.displayName,
    });
    // Simulate a pre-2c legacy open question (noticeUnread IS NULL)
    const db = getOrchestrationDb();
    const legacy = await askOperator({
      question: "Legacy open question?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
    });
    db.prepare("UPDATE operator_requests SET noticeUnread = NULL WHERE id = ?").run(legacy.requestId);

    // Every inbox read returns explicit `unread: boolean`
    const inboxList = await callRpc("operator.inboxList", {
      projectId: project.id,
      view: "waiting",
      includeCounts: true,
    });
    expect(inboxList.ok).toBe(true);
    const listRows = inboxList.payload.requests as Array<{ id: string; unread: unknown }>;
    expect(listRows.find((r) => r.id === asked.requestId)?.unread).toBe(true);
    expect(listRows.find((r) => r.id === legacy.requestId)?.unread).toBe(false);
    expect((inboxList.payload.counts as { unread: number }).unread).toBe(1);

    const inboxListAll = await callRpc("operator.inboxListAll", { view: "waiting" });
    expect(inboxListAll.ok).toBe(true);
    const allRows = inboxListAll.payload.requests as Array<{ id: string; unread: unknown }>;
    expect(allRows.find((r) => r.id === asked.requestId)?.unread).toBe(true);
    expect(allRows.find((r) => r.id === legacy.requestId)?.unread).toBe(false);

    const threadUnread = await callRpc("operator.inboxThread", { id: asked.requestId, projectId: project.id });
    expect(threadUnread.ok).toBe(true);
    expect(threadUnread.payload.unread).toBe(true);

    const threadLegacy = await callRpc("operator.inboxThread", { id: legacy.requestId, projectId: project.id });
    expect(threadLegacy.ok).toBe(true);
    expect(threadLegacy.payload.unread).toBe(false);

    // Other contact's row has noticeUnread IS NULL and unread: false
    const otherGet = await callRpc("operator.getRequest", { requestId: otherAsked.requestId });
    expect(otherGet.ok).toBe(true);
    expect((otherGet.payload.request as { unread: unknown }).unread).toBe(false);
    const otherRaw = db
      .prepare("SELECT noticeUnread FROM operator_requests WHERE id = ?")
      .get(otherAsked.requestId) as {
      noticeUnread: number | null;
    };
    expect(otherRaw.noticeUnread).toBeNull();

    // Legacy `unreadNotices: true` does not duplicate pending questions as notices
    expect(listOperatorRequests({ unreadNotices: true }).map((r) => r.id)).not.toContain(asked.requestId);
  });

  it("marks read on open, makes unread again on ask revision, and does NOT make unread on quiet facts/card-only updates", async () => {
    const project = createProject({ name: "S2C Revision Project" });
    setSessionProjectId(CHAT_A, project.id);

    cardsById.set(CARD_LIFT_ID, {
      uiId: CARD_LIFT_ID,
      sessionKey: CHAT_A,
      state: "open",
      round: 1,
      revision: 1,
      finalActions: [],
      spec: { components: [{ id: "root", component: "Text", text: "Summary" }] },
      data: {},
    });

    const asked = await askOperator({
      question: "Deploy release 1.0?",
      body: { markdown: "Initial summary", uiIds: [CARD_LIFT_ID] },
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
    });
    expect(getOperatorRequest(asked.requestId)?.unread).toBe(true);

    // Opening marks it read while keeping it in waiting
    const markRead = await callRpc("operator.markNoticesRead", { requestIds: [asked.requestId] });
    expect(markRead.ok).toBe(true);
    expect(markRead.payload).toEqual({ marked: 1 });
    const afterRead = await callRpc("operator.getRequest", { requestId: asked.requestId });
    expect((afterRead.payload.request as { unread: boolean; readAt?: string }).unread).toBe(false);
    expect((afterRead.payload.request as { readAt?: string }).readAt).toBeTruthy();

    // A body edit shows as an edit (updatedMark and a new updatedAt) but stays read: a facts-only update is quiet
    const readUpdatedAt = (afterRead.payload.request as { updatedAt: string }).updatedAt;
    const bodyEdit = updateOwnQuestion({
      requestId: asked.requestId,
      sessionKey: CHAT_A,
      body: { markdown: "Updated metrics only", uiIds: [CARD_LIFT_ID] },
    });
    expect(bodyEdit.ok).toBe(true);
    const afterBodyEdit = await callRpc("operator.getRequest", { requestId: asked.requestId });
    expect((afterBodyEdit.payload.request as { updated?: boolean; unread: boolean }).updated).toBe(true);
    expect((afterBodyEdit.payload.request as { unread: boolean }).unread).toBe(false);
    const editedAt = (afterBodyEdit.payload.request as { updatedAt: string }).updatedAt;
    expect(Date.parse(editedAt)).toBeGreaterThanOrEqual(Date.parse(readUpdatedAt));

    // The same body again changes nothing
    const sameBody = updateOwnQuestion({
      requestId: asked.requestId,
      sessionKey: CHAT_A,
      body: { markdown: "Updated metrics only", uiIds: [CARD_LIFT_ID] },
    });
    expect(sameBody.ok).toBe(true);
    const afterSame = await callRpc("operator.getRequest", { requestId: asked.requestId });
    expect((afterSame.payload.request as { unread: boolean }).unread).toBe(false);
    expect((afterSame.payload.request as { updatedAt: string }).updatedAt).toBe(editedAt);

    // Card-only update (`ui_update`) also leaves it read
    await callRpc("operator.markNoticesRead", { requestIds: [asked.requestId] });
    noteOperatorBodyCardUpdated(CARD_LIFT_ID);
    const afterCard = await callRpc("operator.getRequest", { requestId: asked.requestId });
    expect((afterCard.payload.request as { updated?: boolean; unread: boolean }).updated).toBe(true);
    expect((afterCard.payload.request as { unread: boolean }).unread).toBe(false);

    // Revising the ask itself makes it unread again alongside updatedMark
    const askRevision = updateOwnQuestion({
      requestId: asked.requestId,
      sessionKey: CHAT_A,
      question: "Deploy release 1.1 with hotfix instead?",
    });
    expect(askRevision.ok).toBe(true);
    const afterAskRev = await callRpc("operator.getRequest", { requestId: asked.requestId });
    expect((afterAskRev.payload.request as { updated?: boolean; unread: boolean }).updated).toBe(true);
    expect((afterAskRev.payload.request as { unread: boolean }).unread).toBe(true);
  });

  it("supports markNoticesRead({ unread: true }) for waiting entries only and skips settled/other-contact rows", async () => {
    const project = createProject({ name: "S2C Mark Unread Project" });
    setSessionProjectId(CHAT_A, project.id);
    const otherContact = createContact({
      listId: MAIN_LIST_ID,
      kind: "customer",
      displayName: "Partner",
    });

    // 1. Read pending question (still in Waiting) -> flips back to unread
    const pendingQ = await askOperator({
      question: "Review PR?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
    });
    await callRpc("operator.markNoticesRead", { requestIds: [pendingQ.requestId] });
    const savedReadAt = getOperatorRequest(pendingQ.requestId)?.readAt;
    expect(savedReadAt).toBeTruthy();

    // 2. Unread info notice (still in Waiting) -> already unread, not skipped
    const unreadInfo = await notifyOperator({
      message: "Build succeeded",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
      kind: "info",
      cancelReason: "info_only",
    });

    // 3. Already-read info notice (settled in History) -> skipped, stays out of Waiting
    const readInfo = await notifyOperator({
      message: "Old notice",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
      kind: "info",
      cancelReason: "info_only",
    });
    await callRpc("operator.markNoticesRead", { requestIds: [readInfo.requestId] });

    // 4. Answered question (settled in History) -> skipped, stays out of Waiting
    const answeredQ = await askOperator({
      question: "Already answered?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
    });
    await respondToOperatorRequest({ requestId: answeredQ.requestId, answer: "Yes", via: "in-app" });

    // 5. Dismissed question (settled in History) -> skipped
    const dismissedQ = await askOperator({
      question: "Already dismissed?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
    });
    await dismissOperatorRequest({ requestId: dismissedQ.requestId, via: "in-app", undoWindowMs: 0 });

    // 6. Non-primary-operator question -> skipped
    const otherQ = await askOperator({
      question: "Partner approval?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
      recipientContactId: otherContact.id,
      recipientDisplayName: otherContact.displayName,
    });

    const res = await callRpc("operator.markNoticesRead", {
      requestIds: [
        pendingQ.requestId,
        unreadInfo.requestId,
        readInfo.requestId,
        answeredQ.requestId,
        dismissedQ.requestId,
        otherQ.requestId,
        "nonexistent-id",
      ],
      unread: true,
    });
    expect(res.ok).toBe(true);
    expect(res.payload).toEqual({
      marked: 1,
      skipped: [readInfo.requestId, answeredQ.requestId, dismissedQ.requestId, otherQ.requestId, "nonexistent-id"],
    });

    // Pending question flipped back to unread while keeping readAt
    const pendingRow = getOperatorRequest(pendingQ.requestId);
    expect(pendingRow?.unread).toBe(true);
    expect(pendingRow?.readAt).toBe(savedReadAt);

    // Settled rows did NOT re-enter Waiting
    const waiting = queryInboxView({ view: "waiting", projectId: project.id });
    const waitingIds = waiting.requests.map((r) => r.id);
    expect(waitingIds).toContain(pendingQ.requestId);
    expect(waitingIds).toContain(unreadInfo.requestId);
    expect(waitingIds).not.toContain(readInfo.requestId);
    expect(waitingIds).not.toContain(answeredQ.requestId);
    expect(waitingIds).not.toContain(dismissedQ.requestId);

    // Invalid non-boolean `unread` param refused
    const badRes = await callRpc("operator.markNoticesRead", {
      requestIds: [pendingQ.requestId],
      unread: "yes",
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.payload.error).toBe("invalid_params");
  });

  it("enforces operator gate, pretend fence, and downloaded-app refusal on markNoticesRead({ unread: true })", async () => {
    const realProject = createProject({ name: "Real S2C Project" });
    const pretendProject = createProject({ name: "Pretend S2C Project" });
    setSessionProjectId(CHAT_A, realProject.id);
    setSessionProjectId(CHAT_PRETEND, pretendProject.id);

    const realReq = await askOperator({
      question: "Real question?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
    });
    const pretendReq = await askOperator({
      question: "Pretend question?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_PRETEND },
    });
    markOperatorNoticesRead([realReq.requestId, pretendReq.requestId]);

    // Agent tool client is refused
    const agentRes = await callRpc(
      "operator.markNoticesRead",
      { requestIds: [realReq.requestId], unread: true },
      AGENT_TOOL_CLIENT,
    );
    expect(agentRes.ok).toBe(false);
    expect(agentRes.payload.error).toBe("operator_only");
    expect(getOperatorRequest(realReq.requestId)?.unread).toBeUndefined();

    // Downloaded app is refused by the handler's operator/owner-minted app gate
    const downloadedApp = {
      source: "downloaded",
      name: "third-party",
      title: "Third party",
      scopeProjectId: realProject.id,
      credential: `appcred_${"c".repeat(32)}`, // secret-scan-ok -- test mark
    } as unknown as AppConnectionMark;
    const downloadedClient = makeClient({ internal: { app: downloadedApp } } as Partial<GatewayClient>);
    const downloadedRes = await callRpc(
      "operator.markNoticesRead",
      { requestIds: [realReq.requestId], unread: true },
      downloadedClient,
    );
    expect(downloadedRes.ok).toBe(false);
    expect(downloadedRes.payload.error).toBe("operator_only");
    expect(getOperatorRequest(realReq.requestId)?.unread).toBeUndefined();

    // Pretend app cannot flip a real row via `unread: true`, even mixed with a pretend row
    const pretendApp: AppConnectionMark = {
      source: "arc",
      name: "arc-live",
      title: "Live arc",
      scopeProjectId: pretendProject.id,
      credential: `appcred_${"d".repeat(32)}`, // secret-scan-ok -- test mark
      mintedByOwner: true,
    };
    const pretendClient = makeClient({ internal: { app: pretendApp } } as Partial<GatewayClient>);
    const lookup: AppProjectLookup = {
      projectOfSession: (key) => (key === CHAT_PRETEND ? pretendProject.id : realProject.id),
      canonicalSessionKey: (key) => key.trim().toLowerCase(),
      jobInProject: () => false,
      isProject: (id) => id === realProject.id || id === pretendProject.id,
      isPretendProject: (id) => id === pretendProject.id,
      sessionOfRequest: appProjectLookup.sessionOfRequest,
    };
    const blockedReal = appProjectScope(
      "operator.markNoticesRead",
      { requestIds: [realReq.requestId], unread: true },
      pretendClient as never,
      lookup,
      { project: pretendProject.id },
    );
    expect(blockedReal.ok).toBe(false);

    const blockedMixed = appProjectScope(
      "operator.markNoticesRead",
      { requestIds: [pretendReq.requestId, realReq.requestId], unread: true },
      pretendClient as never,
      lookup,
      { project: pretendProject.id },
    );
    expect(blockedMixed.ok).toBe(false);

    // Pretend app CAN flip its own pretend row
    const allowedPretend = appProjectScope(
      "operator.markNoticesRead",
      { requestIds: [pretendReq.requestId], unread: true },
      pretendClient as never,
      lookup,
      { project: pretendProject.id },
    );
    expect(allowedPretend.ok).toBe(true);
    const flipRes = await callRpc(
      "operator.markNoticesRead",
      { requestIds: [pretendReq.requestId], unread: true },
      pretendClient,
    );
    expect(flipRes.ok).toBe(true);
    expect(flipRes.payload).toEqual({ marked: 1, skipped: [] });
    expect(getOperatorRequest(pretendReq.requestId)?.unread).toBe(true);
  });

  it("clears noticeUnread on answer, cancel, close, and timeout so settled questions move to history", async () => {
    const project = createProject({ name: "S2C Settle Project" });
    setSessionProjectId(CHAT_A, project.id);

    const qAns = await askOperator({
      question: "Q1?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
    });
    const qCan = await askOperator({
      question: "Q2?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
    });
    const qCls = await askOperator({
      question: "Q3?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
    });
    const qExp = await askOperator({
      question: "Q4?",
      source: { kind: "agent", agentId: "alpha", sessionKey: CHAT_A },
      timeoutMs: 1_000,
    });

    await respondToOperatorRequest({ requestId: qAns.requestId, answer: "Done", via: "in-app" });
    await cancelOperatorRequest({ requestId: qCan.requestId, reason: "withdrawn" });
    await closeOperatorRequest({ requestId: qCls.requestId, outcome: "Closed in chat", via: "chat" });
    getOrchestrationDb()
      .prepare("UPDATE operator_requests SET deadline = ? WHERE id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), qExp.requestId);
    await timeoutPastDeadline();

    const waiting = queryInboxView({ view: "waiting", projectId: project.id, includeCounts: true });
    expect(waiting.requests).toEqual([]);
    expect(waiting.counts?.unread).toBe(0);

    const history = queryInboxView({ view: "history", projectId: project.id });
    const historyIds = history.requests.map((r) => r.id);
    expect(historyIds).toContain(qAns.requestId);
    expect(historyIds).toContain(qCan.requestId);
    expect(historyIds).toContain(qCls.requestId);
    expect(historyIds).toContain(qExp.requestId);
  });

  it("uses partial index idx_operator_requests_unread_notices for unread count with zero table scan", async () => {
    const db = getOrchestrationDb();
    const globalUnread = buildInboxUnreadCountQuery({ view: "waiting" });
    const globalPlan = db
      .prepare(`EXPLAIN QUERY PLAN ${globalUnread.sql}`)
      .all(...(globalUnread.params as Array<string | number | null>)) as Array<{ detail: string }>;
    const globalDetails = globalPlan.map((row) => row.detail).join(" | ");
    expect(globalDetails).toContain("idx_operator_requests_unread_notices");
    expect(globalDetails).not.toMatch(/SCAN operator_requests(?! USING)/);

    const scopedUnread = buildInboxUnreadCountQuery({ view: "waiting", projectId: "proj-1" });
    const scopedPlan = db
      .prepare(`EXPLAIN QUERY PLAN ${scopedUnread.sql}`)
      .all(...(scopedUnread.params as Array<string | number | null>)) as Array<{ detail: string }>;
    const scopedDetails = scopedPlan.map((row) => row.detail).join(" | ");
    expect(scopedDetails).not.toMatch(/SCAN operator_requests(?! USING)/);

    const legacyUnreadNotices = buildListOperatorRequestsQuery({ unreadNotices: true });
    const legacyPlan = db
      .prepare(`EXPLAIN QUERY PLAN ${legacyUnreadNotices.sql}`)
      .all(...(legacyUnreadNotices.params as Array<string | number | null>)) as Array<{ detail: string }>;
    const legacyDetails = legacyPlan.map((row) => row.detail).join(" | ");
    expect(legacyDetails).toContain("idx_operator_requests_unread_notices");
    expect(legacyDetails).not.toMatch(/SCAN operator_requests(?! USING)/);
  });
});

describe("unified inbox step 2c: Part B choice icons, colours, card lifting, and Telegram mapping", () => {
  beforeEach(() => {
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(":memory:");
    setPlayerOneDbPathForTests(":memory:");
    resetInboxWritingGateForTests();
    markInboxWritingSkillConfirmedForTests(CHAT_A);
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    setOperatorConfigReader(() => ({ channels: {}, routing: {} }));
    setOperatorOutboundSender(async () => ({ ok: true }));
    registerNotificationChannel(
      createWebUiNotificationChannel({ emitAlert: () => undefined, hasConnectedBrowser: () => false }),
    );
    cardsById = new Map();
    uninstallBridge = installOperatorChatBridge({
      deliverTurn: async () => true,
      appendPassive: async () => undefined,
      chatTitle: () => undefined,
      getBodyCard: (uiId) => cardsById.get(uiId) ?? null,
    });
  });

  afterEach(() => {
    uninstallBridge?.();
    uninstallBridge = undefined;
    stopOperatorDeadlineTimer();
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    resetInboxWritingGateForTests();
    closeOrchestrationDb();
    closePlayerOneDb();
  });

  it("stores icon and colour inside options JSON, accepts full Lucide + colour aliases, drops reserved/unknown with warnings, and survives update/replace/revisions", async () => {
    const project = createProject({ name: "S2C Choices Project" });
    setSessionProjectId(CHAT_A, project.id);
    const tool = createQuestionsTool("alpha", CHAT_A);

    // Tool description names both icon (Lucide) and colour
    expect(tool.description).toContain("Lucide");
    expect(tool.description).toContain("colour");
    expect(tool.parameters.properties.options.description).toContain("rocket");
    expect(tool.parameters.properties.options.description).toContain("colour");

    // 1. Ask with full Lucide icons (outside 49 card icons), aliases, reserved icon, unknown icon, unknown colour
    const askResult = await tool.execute("call-1", {
      action: "ask",
      question: "Ship the migration now?",
      options: [
        { label: "Ship it", effect: "Deploys to production", icon: "rocket", colour: "green" },
        { label: "Delete draft", icon: "trash-2", colour: "red" },
        { label: "Ignore", icon: "eye-off", colour: "amber" },
        { label: "Snooze", icon: "pause", colour: "blue" },
        { label: "Try primary", icon: "play", colour: "primary" },
        { label: "Fake lock", icon: RESERVED_ICONS[0], colour: "orange" },
        { label: "Weird choice", icon: "not-a-real-lucide-icon", colour: "ultraviolet" },
      ],
    });
    const askedJson = JSON.parse(askResult.content[0].text) as {
      ok: boolean;
      requestId: string;
      warnings?: string[];
    };
    expect(askedJson.ok).toBe(true);
    expect(askedJson.warnings).toEqual([
      `icon '${RESERVED_ICONS[0]}' is reserved for Arc chrome, so it was left off.`,
      "icon 'not-a-real-lucide-icon' isn't in the set, so it was left off.",
      "colour 'ultraviolet' isn't in the set, so 'neutral' was used.",
    ]);

    // Verify stored inside existing `options` JSON column (no migration)
    const rawOptions = getOrchestrationDb()
      .prepare("SELECT options FROM operator_requests WHERE id = ?")
      .get(askedJson.requestId) as { options: string };
    const parsedRaw = JSON.parse(rawOptions.options) as unknown[];
    expect(parsedRaw[0]).toEqual({ label: "Ship it", icon: "rocket", colour: "success" });

    // Returned in `optionDetails` on every inbox read while `options` stays string[]
    const listRes = await callRpc("operator.inboxList", { projectId: project.id, view: "waiting" });
    const row = (listRes.payload.requests as Array<Record<string, unknown>>).find((r) => r.id === askedJson.requestId)!;
    expect(row.options).toEqual([
      "Ship it",
      "Delete draft",
      "Ignore",
      "Snooze",
      "Try primary",
      "Fake lock",
      "Weird choice",
    ]);
    expect(row.optionDetails).toEqual([
      { label: "Ship it", effect: "Deploys to production", icon: "rocket", colour: "success" },
      { label: "Delete draft", icon: "trash-2", colour: "danger" },
      { label: "Ignore", icon: "eye-off", colour: "warning" },
      { label: "Snooze", icon: "pause", colour: "info" },
      { label: "Try primary", icon: "play", colour: "brand" },
      { label: "Fake lock", colour: "warning" },
      { label: "Weird choice", colour: "neutral" },
    ]);

    // 2. Update question only -> icon & colour preserved
    const updRes = await tool.execute("call-2", {
      action: "update",
      requestId: askedJson.requestId,
      question: "Ship migration v2 now?",
    });
    expect(JSON.parse(updRes.content[0].text).ok).toBe(true);
    const afterUpd = await callRpc("operator.getRequest", { requestId: askedJson.requestId });
    expect((afterUpd.payload.request as { optionDetails: unknown }).optionDetails).toEqual(row.optionDetails);

    // 3. Replace with new icons/colours -> prior icons/colours preserved in `revisions`
    const repRes = await tool.execute("call-3", {
      action: "replace",
      requestId: askedJson.requestId,
      question: "Abort or continue?",
      options: [
        { label: "Continue", icon: "flame", colour: "brand" },
        { label: "Abort", icon: "x", colour: "danger" },
      ],
    });
    expect(JSON.parse(repRes.content[0].text).ok).toBe(true);
    const afterRep = await callRpc("operator.getRequest", { requestId: askedJson.requestId });
    const repRow = afterRep.payload.request as {
      optionDetails: unknown[];
      revisions: Array<{ optionMeta?: Record<string, { icon?: string; colour?: string }> }>;
    };
    expect(repRow.optionDetails).toEqual([
      { label: "Continue", icon: "flame", colour: "brand" },
      { label: "Abort", icon: "x", colour: "danger" },
    ]);
    expect(repRow.revisions[0]?.optionMeta?.["Ship it"]).toEqual({ icon: "rocket", colour: "success" });
  });

  it("carries card button icon and tone onto lifted card choices (both shorthand and compiled Row children)", async () => {
    const project = createProject({ name: "S2C Card Lifting Project" });
    setSessionProjectId(CHAT_A, project.id);

    cardsById.set(CARD_COMPILED_ID, {
      uiId: CARD_COMPILED_ID,
      sessionKey: CHAT_A,
      state: "open",
      round: 1,
      revision: 2,
      finalActions: ["approve", "reject", "bad_lock"],
      spec: {
        components: [
          { id: "root", component: "Column", children: ["btn_approve", "btn_reject", "btn_lock"] },
          // Compiled Button shorthand: child -> Row -> [Icon, Text]
          {
            id: "btn_approve",
            component: "Button",
            child: "btn_approve__content",
            tone: "success",
            action: { event: { name: "approve" } },
          },
          { id: "btn_approve__content", component: "Row", children: ["btn_approve__icon", "btn_approve__label"] },
          { id: "btn_approve__icon", component: "Icon", name: "check" },
          { id: "btn_approve__label", component: "Text", text: "Approve" },
          // Direct shorthand props
          {
            id: "btn_reject",
            component: "Button",
            label: "Reject",
            icon: "x",
            tone: "danger",
            action: { name: "reject" },
          },
          // Reserved icon on card must never be lifted
          {
            id: "btn_lock",
            component: "Button",
            label: "Secure",
            icon: "lock",
            tone: "warning",
            action: { name: "bad_lock" },
          },
        ],
      },
      data: {},
    });

    const tool = createQuestionsTool("alpha", CHAT_A);
    const askResult = await tool.execute("call-lift", {
      action: "ask",
      question: "Confirm card action?",
      body: { markdown: "Review below", uiIds: [CARD_COMPILED_ID] },
      options: [{ label: "Defer", icon: "pause", colour: "neutral" }],
    });
    const parsed = JSON.parse(askResult.content[0].text) as { ok: boolean; requestId: string };
    expect(parsed.ok).toBe(true);

    const getRes = await callRpc("operator.getRequest", { requestId: parsed.requestId });
    const req = getRes.payload.request as { optionDetails: unknown[] };
    expect(req.optionDetails).toEqual([
      {
        label: "Approve",
        icon: "check",
        colour: "success",
        fromCard: { uiId: CARD_COMPILED_ID, action: "approve", cardRevision: 2 },
      },
      {
        label: "Reject",
        icon: "x",
        colour: "danger",
        fromCard: { uiId: CARD_COMPILED_ID, action: "reject", cardRevision: 2 },
      },
      { label: "Secure", colour: "warning", fromCard: { uiId: CARD_COMPILED_ID, action: "bad_lock", cardRevision: 2 } },
    ]);
  });

  it("maps icons to emoji prefixes and colours to native styles on Telegram only, leaving other channels unchanged", async () => {
    const optionMeta = {
      "Ship it": { icon: "rocket", colour: "success" as const },
      "Delete it": { icon: "trash-2", colour: "danger" as const },
      "Run now": { icon: "play", colour: "brand" as const },
      "Hold off": { icon: "pause", colour: "warning" as const },
      Hide: { icon: "eye-off", colour: "info" as const },
      Spark: { icon: "flame", colour: "neutral" as const },
    };
    const options = Object.keys(optionMeta);

    const tgInteractive = operatorOptionButtons("req-tg", options, "Ship it", {
      channel: "telegram",
      optionMeta,
    });
    const tgButtons = tgInteractive.blocks[0].type === "buttons" ? tgInteractive.blocks[0].buttons : [];
    expect(tgButtons).toEqual([
      { label: "✓ 🚀 Ship it", value: "opr:req-tg:0", style: "success" },
      { label: "🗑 Delete it", value: "opr:req-tg:1", style: "danger" },
      { label: "▶ Run now", value: "opr:req-tg:2", style: "primary" },
      { label: "⏸ Hold off", value: "opr:req-tg:3" },
      { label: "🙈 Hide", value: "opr:req-tg:4" },
      { label: "Spark", value: "opr:req-tg:5" },
    ]);

    // Slack and Discord stay completely unchanged
    const slackInteractive = operatorOptionButtons("req-sl", options, "Ship it", {
      channel: "slack",
      optionMeta,
    });
    const slackButtons = slackInteractive.blocks[0].type === "buttons" ? slackInteractive.blocks[0].buttons : [];
    expect(slackButtons).toEqual([
      { label: "✓ Ship it", value: "opr:req-sl:0" },
      { label: "Delete it", value: "opr:req-sl:1" },
      { label: "Run now", value: "opr:req-sl:2" },
      { label: "Hold off", value: "opr:req-sl:3" },
      { label: "Hide", value: "opr:req-sl:4" },
      { label: "Spark", value: "opr:req-sl:5" },
    ]);

    // Verify end-to-end through messaging-adapter for telegram plugin
    const sentPayloads: Array<{ interactive?: unknown }> = [];
    const tgChannel = createMessagingNotificationChannel(
      {
        id: "telegram",
        meta: { label: "Telegram" },
        capabilities: { reply: true },
        outbound: { sendPayload: async () => ({ channel: "telegram", messageId: "m1" }) },
        actions: {
          describeMessageTool: () => ({ actions: ["send"], capabilities: ["buttons"] }),
        },
      } as never,
      {
        getConfig: () => ({}) as never,
        send: async (params) => {
          sentPayloads.push({ interactive: params.interactive });
          return { ok: true, messageId: "m1", conversationId: "12345" };
        },
      },
    );
    await tgChannel.deliver({
      itemId: "req-tg-end2end",
      kind: "question",
      level: "normal",
      tags: ["kind:question"],
      senderName: "Alpha",
      text: "Ready?",
      expectReply: true,
      options: ["Approve", "Cancel"],
      optionMeta: {
        Approve: { icon: "check", colour: "success" },
        Cancel: { icon: "x", colour: "danger" },
      },
      targets: [{ chat_id: "12345" }],
    });
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]?.interactive).toEqual({
      blocks: [
        {
          type: "buttons",
          buttons: [
            { label: "✅ Approve", value: "opr:req-tg-end2end:0", style: "success" },
            { label: "❌ Cancel", value: "opr:req-tg-end2end:1", style: "danger" },
          ],
        },
      ],
    });
  });
});
