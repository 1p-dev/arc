import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  markInboxWritingSkillConfirmedForTests,
  resetInboxWritingGateForTests,
} from "../../agents/tools/operator/inbox-writing-gate.js";
import { createQuestionsTool } from "../../agents/tools/operator/questions.js";
import { ensureOperatorCard } from "../../flowdown/runtime/operator-card.js";
import { GATEWAY_CLIENT_IDS } from "../../gateway/protocol/client-info.js";
import { operatorHandlers } from "../../gateway/server-methods/operator.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
  type NotificationChannel,
  type NotificationUpdateInput,
} from "../../notifications/index.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { replaceOwnQuestion } from "./ask-own-question.js";
import { buildInboxViewQuery, queryInboxView } from "./inbox-query.js";
import { updateOwnQuestion } from "./own-questions.js";
import * as registry from "./registry.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  closeOperatorRequest,
  dismissOperatorRequest,
  getOperatorRequest,
  listOperatorRequests,
  notifyOperator,
  recordOperatorRequestDelivery,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  startOperatorDeadlineTimer,
  stopOperatorDeadlineTimer,
  timeoutPastDeadline,
} from "./registry.js";
import { installOperatorChatBridge, type OperatorChatBridge } from "./request-entries.js";

const CREATOR_CHAT = "agent:main:aa:s2-creator";
const REPLY_TARGET_CHAT = "agent:main:aa:s2-lead";

const WEB_UI_CLIENT = {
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
} as GatewayClient;

type DeliveredTurn = Parameters<OperatorChatBridge["deliverTurn"]>[0];

let deliveredTurns: DeliveredTurn[];
let channelUpdates: Array<{ channel: string; input: NotificationUpdateInput }>;
let uninstallBridge: (() => void) | undefined;

async function callRpc(
  method: string,
  params: Record<string, unknown>,
  client: GatewayClient | null | undefined = WEB_UI_CLIENT,
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  let out = { ok: false, payload: {} as Record<string, unknown> };
  const handler = (operatorHandlers as Record<string, (...args: unknown[]) => Promise<void> | void>)[method];
  if (!handler) {
    return { ok: false, payload: { error: "method_not_found" } };
  }
  await handler({
    params,
    client,
    respond: (ok: boolean, payload: unknown) => {
      out = { ok, payload: (payload ?? {}) as Record<string, unknown> };
    },
  });
  return out;
}

async function callQuestions(params: Record<string, unknown>, sessionKey = CREATOR_CHAT) {
  const tool = createQuestionsTool("main", sessionKey);
  const res = await tool.execute("call-1", params);
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

function makeTestChannel(id: string, canUpdate: boolean): NotificationChannel {
  return {
    id,
    declare: () => ({
      id,
      label: id,
      addressing: { kind: "configured", fields: [{ key: "chat_id", label: "Chat" }], multiple: false },
      payload: { content: "full", markdown: true },
      answering: { modes: ["text-reply"] },
      canUpdate,
      navigation: { openItem: false, openChat: false, openFreshChat: false },
      testable: false,
    }),
    canDeliverNow: () => ({ ok: true }),
    deliver: async () => ({ ok: true, deliveries: [] }),
    ...(canUpdate
      ? {
          update: async (input: NotificationUpdateInput) => {
            channelUpdates.push({ channel: id, input });
            return true;
          },
        }
      : {}),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-12-15T01:00:00.000Z"));
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(":memory:");
  resetInboxWritingGateForTests();
  markInboxWritingSkillConfirmedForTests(CREATOR_CHAT);
  markInboxWritingSkillConfirmedForTests(REPLY_TARGET_CHAT);
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  deliveredTurns = [];
  channelUpdates = [];
  registerNotificationChannel(
    createWebUiNotificationChannel({ emitAlert: () => undefined, hasConnectedBrowser: () => false }),
  );
  registerNotificationChannel(makeTestChannel("telegram", true));
  registerNotificationChannel(makeTestChannel("email", false));
  setOperatorConfigReader(() => ({
    channels: {},
    routing: { default: ["in-app"], normal: ["in-app"], urgent: ["in-app"], low: ["in-app"] },
  }));
  setOperatorOutboundSender(async () => ({ ok: true }));
  uninstallBridge = installOperatorChatBridge({
    appendPassive: async () => {},
    deliverTurn: async (turn) => {
      deliveredTurns.push(turn);
      return { deliveryId: `del-${deliveredTurns.length}`, status: "queued" };
    },
    chatTitle: () => "Test Chat",
    canReplyToSession: (asker, target) => asker === target || (asker === CREATOR_CHAT && target === REPLY_TARGET_CHAT),
  });
});

afterEach(() => {
  uninstallBridge?.();
  uninstallBridge = undefined;
  stopOperatorDeadlineTimer();
  vi.useRealTimers();
  resetInboxWritingGateForTests();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
});

describe("unified inbox step 2: one identity on update & replace, revisions, channel edits, updated mark", () => {
  it("update keeps one entry id after channel delivery, edits only canUpdate channels, caps revisions at 5 newest-first, and bumps updatedAt on ask change", async () => {
    const first = await callQuestions({
      action: "ask",
      question: "First entry?",
      tagline: "Old tagline",
      options: ["Yes", "No"],
      body: { markdown: "See [v1](https://example.com/v1)" },
    });
    const firstId = String(first.requestId);

    vi.advanceTimersByTime(10_000);
    const second = await callQuestions({
      action: "ask",
      question: "Second entry?",
    });
    const secondId = String(second.requestId);

    // Record channel deliveries: telegram (canUpdate=true) and email (canUpdate=false)
    recordOperatorRequestDelivery({
      requestId: firstId,
      channel: "telegram",
      conversationId: "tg-chat-1",
      messageId: "msg-tg-1",
    });
    recordOperatorRequestDelivery({
      requestId: firstId,
      channel: "email",
      conversationId: "ops@example.com",
      messageId: "msg-email-1",
    });

    // Initially second is newer than first
    expect(listOperatorRequests({ status: "pending" }).map((r) => r.id)).toEqual([secondId, firstId]);

    // Update first 6 times to verify revision cap at 5 and newest-first order
    for (let i = 2; i <= 7; i++) {
      vi.advanceTimersByTime(5_000);
      const res = updateOwnQuestion({
        requestId: firstId,
        sessionKey: CREATOR_CHAT,
        question: `Revised v${i}?`,
        tagline: `Tagline v${i}`,
        options: [`OptA-${i}`, `OptB-${i}`],
        body: { markdown: `See [v${i}](https://example.com/v${i})` },
      });
      expect(res).toEqual({ ok: true, revision: i });
    }

    const row = getOperatorRequest(firstId)!;
    expect(row.id).toBe(firstId);
    expect(row.revision).toBe(7);
    expect(row.question).toBe("Revised v7?");
    expect(row.tagline).toBe("Tagline v7");
    expect(row.updated).toBe(true);
    expect(row.revisions).toHaveLength(5);
    // Newest previous revision first (v6 down to v2; v1 dropped)
    expect(row.revisions?.map((r) => r.revision)).toEqual([6, 5, 4, 3, 2]);
    expect(row.revisions?.[0]).toMatchObject({
      revision: 6,
      question: "Revised v6?",
      tagline: "Tagline v6",
      options: ["OptA-6", "OptB-6"],
      body: { markdown: "See [v6](https://example.com/v6)" },
    });

    // Bumping updatedAt on an ask change re-sorts firstId back to the top ahead of secondId
    expect(listOperatorRequests({ status: "pending" }).map((r) => r.id)).toEqual([firstId, secondId]);

    // Channel copy edits ran ONLY for telegram (canUpdate=true), NEVER for email (canUpdate=false)
    expect(channelUpdates.length).toBeGreaterThan(0);
    expect(channelUpdates.every((u) => u.channel === "telegram")).toBe(true);
    expect(channelUpdates.at(-1)?.input).toMatchObject({
      itemId: firstId,
      outcome: "updated",
      text: "Revised v7?",
    });

    // Clearing the updated mark via operator.markNoticesRead clears `updated` without closing pending row
    const markRes = await callRpc("operator.markNoticesRead", { requestIds: [firstId] });
    expect(markRes.ok).toBe(true);
    expect(markRes.payload).toEqual({ marked: 1 });
    const afterRead = getOperatorRequest(firstId)!;
    expect(afterRead.status).toBe("pending");
    expect(afterRead.updated).toBeUndefined();
  });

  it("a body edit is an edit: it saves a revision, bumps updatedAt and moves the entry up; the same body changes nothing", async () => {
    const older = await callQuestions({
      action: "ask",
      question: "Review dashboard card?",
      body: { markdown: "Dashboard summary step 1" },
    });
    const olderId = String(older.requestId);
    const initialUpdatedAt = getOperatorRequest(olderId)!.updatedAt;

    vi.advanceTimersByTime(10_000);
    const newer = await callQuestions({
      action: "ask",
      question: "Newer entry?",
    });
    const newerId = String(newer.requestId);
    expect(listOperatorRequests({ status: "pending" }).map((r) => r.id)).toEqual([newerId, olderId]);

    // The same body again: no revision, no mark, no move.
    vi.advanceTimersByTime(10_000);
    const sameBody = updateOwnQuestion({
      requestId: olderId,
      sessionKey: CREATOR_CHAT,
      body: { markdown: "Dashboard summary step 1" },
    });
    expect(sameBody).toEqual({ ok: true, revision: 1 });
    const afterSame = getOperatorRequest(olderId)!;
    expect(afterSame.updated).toBeUndefined();
    expect(afterSame.revisions ?? []).toHaveLength(0);
    expect(afterSame.updatedAt).toBe(initialUpdatedAt);
    expect(listOperatorRequests({ status: "pending" }).map((r) => r.id)).toEqual([newerId, olderId]);

    // A body edit: updated mark, a revision, a new updatedAt, and the entry moves to the top.
    vi.advanceTimersByTime(10_000);
    const bodyUpdate = updateOwnQuestion({
      requestId: olderId,
      sessionKey: CREATOR_CHAT,
      body: { markdown: "Dashboard summary step 2" },
    });
    expect(bodyUpdate).toEqual({ ok: true, revision: 2 });
    const afterBodyUpdate = getOperatorRequest(olderId)!;
    expect(afterBodyUpdate.updated).toBe(true);
    expect(afterBodyUpdate.revision).toBe(2);
    expect(afterBodyUpdate.revisions).toHaveLength(1);
    expect(afterBodyUpdate.revisions?.[0]?.body).toEqual({ markdown: "Dashboard summary step 1" });
    expect(afterBodyUpdate.updatedAt).not.toBe(initialUpdatedAt);
    expect(listOperatorRequests({ status: "pending" }).map((r) => r.id)).toEqual([olderId, newerId]);

    // An ask change (new wording/options) is an edit too.
    vi.advanceTimersByTime(10_000);
    const askUpdate = updateOwnQuestion({
      requestId: olderId,
      sessionKey: CREATOR_CHAT,
      question: "Approve updated rollout?",
      options: ["Approve", "Hold"],
    });
    expect(askUpdate).toEqual({ ok: true, revision: 3 });
    expect(getOperatorRequest(olderId)!.updatedAt).not.toBe(afterBodyUpdate.updatedAt);
  });

  it("replace keeps the same entry id, snapshots previous ask into revisions, and creates no twin rows in History", async () => {
    const asked = await callQuestions({
      action: "ask",
      question: "Deploy v1?",
      tagline: "Release v1",
      options: ["Ship v1", "Hold"],
    });
    const id = String(asked.requestId);

    vi.advanceTimersByTime(5_000);
    const replaced = await replaceOwnQuestion({
      agentId: "main",
      sessionKey: CREATOR_CHAT,
      requestId: id,
      question: "Deploy v2 instead?",
      tagline: "Release v2",
      options: ["Ship v2", "Wait"],
    });

    expect(replaced.ok).toBe(true);
    if (replaced.ok) {
      expect(replaced.requestId).toBe(id);
      expect(replaced.revision).toBe(2);
    }

    const row = getOperatorRequest(id)!;
    expect(row.status).toBe("pending");
    expect(row.question).toBe("Deploy v2 instead?");
    expect(row.tagline).toBe("Release v2");
    expect(row.options).toEqual(["Ship v2", "Wait"]);
    expect(row.revision).toBe(2);
    expect(row.updated).toBe(true);
    expect(row.revisions).toHaveLength(1);
    expect(row.revisions?.[0]).toMatchObject({
      revision: 1,
      question: "Deploy v1?",
      tagline: "Release v1",
      options: ["Ship v1", "Hold"],
    });

    // Zero twin rows in table or history
    expect(listOperatorRequests()).toHaveLength(1);
    expect(queryInboxView({ view: "history" }).requests).toHaveLength(0);
  });
});

describe("unified inbox step 2: stale-press revision check on operator.respondToRequest", () => {
  it("refuses a stale revision press with stale_revision + current entry, accepts current revision, and keeps omission working", async () => {
    const asked = await askOperator({
      question: "Original ask?",
      options: ["Approve", "Reject"],
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    expect(getOperatorRequest(asked.requestId)?.revision).toBe(1);

    updateOwnQuestion({
      requestId: asked.requestId,
      sessionKey: CREATOR_CHAT,
      question: "Updated ask with new terms?",
      options: ["Approve new", "Reject"],
    });

    // Stale press (revision 1 while entry is at revision 2) is refused with current entry
    const stale = await callRpc("operator.respondToRequest", {
      requestId: asked.requestId,
      answer: "Approve",
      revision: 1,
    });
    expect(stale.ok).toBe(false);
    expect(stale.payload).toMatchObject({
      ok: false,
      sourceHandled: false,
      error: "stale_revision",
      revision: 2,
      request: {
        id: asked.requestId,
        revision: 2,
        question: "Updated ask with new terms?",
        status: "pending",
      },
    });
    expect(getOperatorRequest(asked.requestId)?.status).toBe("pending");
    expect(deliveredTurns).toHaveLength(0);

    // Invalid revision rejected cleanly
    const badRev = await callRpc("operator.respondToRequest", {
      requestId: asked.requestId,
      answer: "Approve new",
      revision: 0,
    });
    expect(badRev.ok).toBe(false);
    expect(badRev.payload.error).toBe("invalid_revision");

    // Current revision succeeds
    const fresh = await callRpc("operator.respondToRequest", {
      requestId: asked.requestId,
      answer: "Approve new",
      revision: 2,
    });
    expect(fresh.ok).toBe(true);
    expect(getOperatorRequest(asked.requestId)?.status).toBe("answered");

    // Legacy caller omitting revision still works even after an update
    const askedLegacy = await askOperator({
      question: "Legacy ask?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    updateOwnQuestion({
      requestId: askedLegacy.requestId,
      sessionKey: CREATOR_CHAT,
      question: "Legacy updated?",
    });
    const noRev = await callRpc("operator.respondToRequest", {
      requestId: askedLegacy.requestId,
      answer: "Sounds good",
    });
    expect(noRev.ok).toBe(true);
    expect(getOperatorRequest(askedLegacy.requestId)?.status).toBe("answered");
  });
});

describe("unified inbox step 2: dismiss with 10-second Undo surviving restarts", () => {
  it("hides entry during the 10 s Undo window without notifying the agent, restores on undoDismiss, and blocks concurrent dismiss/answer", async () => {
    startOperatorDeadlineTimer();
    const asked = await askOperator({
      question: "Dismiss then undo?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });

    const dismissed = await callRpc("operator.dismissRequest", { requestId: asked.requestId });
    expect(dismissed.ok).toBe(true);
    const req = dismissed.payload.request as Record<string, unknown>;
    expect(req.status).toBe("dismissed");
    expect(req.dismissUndoUntil).toEqual(expect.any(String));

    // Entry leaves waiting lists immediately, nothing delivered to agent yet
    expect(queryInboxView({ view: "waiting" }).requests).toHaveLength(0);
    expect(deliveredTurns).toHaveLength(0);

    // While pending-dismissed, a second dismiss or an answer loses cleanly with already_dismissed
    const secondDismiss = await callRpc("operator.dismissRequest", { requestId: asked.requestId });
    expect(secondDismiss.ok).toBe(false);
    expect(secondDismiss.payload.error).toBe("already_dismissed");

    const answerWhilePending = await callRpc("operator.respondToRequest", {
      requestId: asked.requestId,
      answer: "Yes",
    });
    expect(answerWhilePending.ok).toBe(false);
    expect(answerWhilePending.payload.error).toBe("already_dismissed");

    // Undo inside the 10 s window restores to pending and still sends nothing even after 10 s pass
    vi.advanceTimersByTime(5_000);
    const undone = await callRpc("operator.undoDismiss", { requestId: asked.requestId });
    expect(undone.ok).toBe(true);
    expect((undone.payload.request as Record<string, unknown>).status).toBe("pending");
    expect((undone.payload.request as Record<string, unknown>).dismissUndoUntil).toBeUndefined();
    expect(queryInboxView({ view: "waiting" }).requests.map((r) => r.id)).toEqual([asked.requestId]);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(deliveredTurns).toHaveLength(0);
    expect(getOperatorRequest(asked.requestId)?.status).toBe("pending");
  });

  it("finalises dismissal on timer expiry and across a simulated gateway restart, and refuses undo after the window", async () => {
    startOperatorDeadlineTimer();
    const asked = await askOperator({
      question: "Survive restart dismiss?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
      replyTo: REPLY_TARGET_CHAT,
    });

    const dismissed = await callRpc("operator.dismissRequest", {
      requestId: asked.requestId,
      reason: "Not needed",
    });
    expect(dismissed.ok).toBe(true);
    expect(deliveredTurns).toHaveLength(0);

    // Simulate gateway shutdown/restart before the 10 s window expires
    stopOperatorDeadlineTimer();
    vi.advanceTimersByTime(11_000);

    // Boot restarts deadline timer -> finalises due pending dismissal immediately
    startOperatorDeadlineTimer();
    await vi.advanceTimersByTimeAsync(100);

    expect(deliveredTurns).toHaveLength(1);
    expect(deliveredTurns[0].sessionKey).toBe(REPLY_TARGET_CHAT);
    expect(deliveredTurns[0].input.data).toMatchObject({ event: "dismissed", requestId: asked.requestId });
    expect(deliveredTurns[0].input.origin).toBe("api");
    expect(getOperatorRequest(asked.requestId)?.dismissUndoUntil).toBeUndefined();

    // Idempotent second finalisation delivers nothing twice
    const finalize = (registry as Record<string, unknown>).finalizeDuePendingDismissals as
      | (() => Promise<{ finalized: number }>)
      | undefined;
    expect(finalize).toBeDefined();
    expect(await finalize!()).toEqual({ finalized: 0 });
    expect(deliveredTurns).toHaveLength(1);

    // Undo after finalisation is refused
    const lateUndo = await callRpc("operator.undoDismiss", { requestId: asked.requestId });
    expect(lateUndo.ok).toBe(false);
    expect(lateUndo.payload.error).toBe("not_undoable");

    // Validation bounds (> 30000 or < 0 refused)
    const asked2 = await askOperator({
      question: "Bounds check?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    expect((await callRpc("operator.dismissRequest", { requestId: asked2.requestId, undoWindowMs: 30_001 })).ok).toBe(
      false,
    );
    expect((await callRpc("operator.dismissRequest", { requestId: asked2.requestId, undoWindowMs: -1 })).ok).toBe(
      false,
    );
  });
});

describe("unified inbox step 2: indexed history view & EXPLAIN QUERY PLAN", () => {
  it("lists answered, dismissed, closed, expired and withdrawn entries newest first, paged by cursor, filtered by project and tags, with zero full scans", async () => {
    const db = getOrchestrationDb();
    const PROJ_A = "proj-alpha";
    const PROJ_B = "proj-beta";

    const tagWithProject = (id: string, projectId: string, freeTags: string[] = []) => {
      const row = getOperatorRequest(id)!;
      const tags = [...(row.tags ?? []), `project:${projectId}`, ...freeTags];
      db.prepare("UPDATE operator_requests SET tags = ? WHERE id = ?").run(JSON.stringify(tags), id);
      const ins = db.prepare("INSERT OR IGNORE INTO operator_request_tags (requestId, tag) VALUES (?, ?)");
      for (const t of tags) {
        ins.run(id, t);
      }
    };

    // 1. Answered (proj-alpha, tag: deploy)
    const qAnswered = await askOperator({
      question: "Answered?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    tagWithProject(qAnswered.requestId, PROJ_A, ["deploy"]);
    vi.advanceTimersByTime(1_000);
    await respondToOperatorRequest({ requestId: qAnswered.requestId, answer: "Yes", via: "in-app" });

    // 2. Dismissed (proj-alpha, tag: deploy)
    vi.advanceTimersByTime(1_000);
    const qDismissed = await askOperator({
      question: "Dismissed?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    tagWithProject(qDismissed.requestId, PROJ_A, ["deploy"]);
    await dismissOperatorRequest({ requestId: qDismissed.requestId, via: "in-app", undoWindowMs: 0 });

    // 3. Closed (proj-alpha, tag: billing)
    vi.advanceTimersByTime(1_000);
    const qClosed = await askOperator({
      question: "Closed?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    tagWithProject(qClosed.requestId, PROJ_A, ["billing"]);
    await closeOperatorRequest({ requestId: qClosed.requestId, outcome: "Handled" });

    // 4. Expired (proj-alpha, tag: deploy)
    vi.advanceTimersByTime(1_000);
    const qExpired = await askOperator({
      question: "Expired?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
      timeoutMs: 500,
    });
    tagWithProject(qExpired.requestId, PROJ_A, ["deploy"]);
    vi.advanceTimersByTime(1_000);
    await timeoutPastDeadline();

    // 5. Withdrawn (proj-beta)
    vi.advanceTimersByTime(1_000);
    const qWithdrawn = await askOperator({
      question: "Withdrawn?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    tagWithProject(qWithdrawn.requestId, PROJ_B, ["deploy"]);
    await callQuestions({ action: "withdraw", requestId: qWithdrawn.requestId, reason: "out_of_date" });

    // 6. Still pending (must NOT appear in history)
    const qPending = await askOperator({
      question: "Still waiting?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    tagWithProject(qPending.requestId, PROJ_A, ["deploy"]);

    // 7. Unread info entry (must NOT appear in history until read/dismissed, still in alerts-history)
    const unreadInfo = await notifyOperator({
      message: "Unread info",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
      kind: "info",
    });
    tagWithProject(unreadInfo.requestId, PROJ_A, ["deploy"]);

    // Full history newest first (5 settled entries, excluding pending & unread info)
    const allHistory = queryInboxView({ view: "history", limit: 10 });
    expect(allHistory.requests.map((r) => r.id)).toEqual([
      qWithdrawn.requestId,
      qExpired.requestId,
      qClosed.requestId,
      qDismissed.requestId,
      qAnswered.requestId,
    ]);

    // Filter by project + tag + cursor pagination
    const page1 = queryInboxView({
      view: "history",
      projectId: PROJ_A,
      tags: { all: ["deploy"] },
      limit: 2,
    });
    expect(page1.requests.map((r) => r.id)).toEqual([qExpired.requestId, qDismissed.requestId]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = queryInboxView({
      view: "history",
      projectId: PROJ_A,
      tags: { all: ["deploy"] },
      limit: 2,
      before: page1.nextCursor!,
    });
    expect(page2.requests.map((r) => r.id)).toEqual([qAnswered.requestId]);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();

    // Alerts' existing alerts-history keeps working (includes unreadInfo just as before)
    const alertsHistory = queryInboxView({ view: "alerts-history", limit: 20 });
    expect(alertsHistory.requests.map((r) => r.id)).toContain(unreadInfo.requestId);
    expect(alertsHistory.requests.map((r) => r.id)).toContain(qAnswered.requestId);

    // EXPLAIN QUERY PLAN proof:
    // 1. Seed the real operator contact so `recipient: "mine"` generates the
    //    production `(recipientContactId = ? OR recipientContactId IS NULL)` clause.
    const op = ensureOperatorCard();
    // 2. Pending-dismiss timer & finalize queries must use the partial index
    //    `idx_operator_requests_pending_dismiss` instead of scanning dismissed history.
    const nextDueSql = (registry as { PENDING_DISMISS_NEXT_DUE_SQL?: string }).PENDING_DISMISS_NEXT_DUE_SQL;
    const dueRowsSql = (registry as { PENDING_DISMISS_DUE_ROWS_SQL?: string }).PENDING_DISMISS_DUE_ROWS_SQL;
    expect(nextDueSql).toBeTruthy();
    expect(dueRowsSql).toBeTruthy();
    const nextDuePlan = (db.prepare(`EXPLAIN QUERY PLAN ${nextDueSql}`).all() as Array<{ detail: string }>)
      .map((r) => r.detail)
      .join("\n");
    expect(nextDuePlan, `nextDue must use partial pending-dismiss index:\n${nextDuePlan}`).toMatch(
      /USING (?:COVERING )?INDEX idx_operator_requests_pending_dismiss/i,
    );
    const dueRowsPlan = (
      db.prepare(`EXPLAIN QUERY PLAN ${dueRowsSql}`).all(new Date().toISOString()) as Array<{ detail: string }>
    )
      .map((r) => r.detail)
      .join("\n");
    expect(dueRowsPlan, `finalizeDuePendingDismissals must use partial pending-dismiss index:\n${dueRowsPlan}`).toMatch(
      /USING (?:COVERING )?INDEX idx_operator_requests_pending_dismiss/i,
    );

    // 3. Project-scoped waiting and history queries must drive their outer loop
    //    from `operator_request_tags` (`sqlite_autoindex_operator_request_tags_1 (tag=?)`),
    //    not from `idx_operator_requests_recipient_*` or `idx_operator_requests_status_*`.
    const projectShapes = [
      buildInboxViewQuery({ view: "waiting", projectId: PROJ_A, recipient: "mine", limit: 20 }),
      buildInboxViewQuery({ view: "waiting", projectId: PROJ_A, recipient: op.id, limit: 20 }),
      buildInboxViewQuery({ view: "history", projectId: PROJ_A, recipient: "mine", limit: 20 }),
      buildInboxViewQuery({ view: "history", projectId: PROJ_A, recipient: op.id, limit: 20 }),
      buildInboxViewQuery({ view: "history", projectId: PROJ_A, tags: { all: ["deploy"] }, limit: 20 }),
      buildInboxViewQuery({
        view: "history",
        projectId: PROJ_A,
        before: page1.nextCursor!,
        limit: 20,
      }),
    ];
    for (const q of projectShapes) {
      const lines = (
        db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...(q.params as string[])) as Array<{ detail: string }>
      ).map((r) => r.detail);
      const plan = lines.join("\n");
      expect(plan, `Project query must not full-scan operator_requests:\n${q.sql}\nPLAN:\n${plan}`).not.toMatch(
        /\bSCAN (?:operator_requests|r)\b(?! USING (?:COVERING )?INDEX)/i,
      );
      expect(plan, `Project query must drive from operator_request_tags index:\n${q.sql}\nPLAN:\n${plan}`).toMatch(
        /SEARCH operator_request_tags USING (?:COVERING )?INDEX sqlite_autoindex_operator_request_tags_1 \(tag=\?\)/i,
      );
      expect(
        plan,
        `Project query must not drive from recipient/status index on operator_requests:\n${q.sql}\nPLAN:\n${plan}`,
      ).not.toMatch(/USING INDEX idx_operator_requests_(?:recipient_status|status)_/i);
    }

    // 4. Unfiltered waiting & history shapes must also avoid full-table scans.
    const unfilteredShapes = [
      buildInboxViewQuery({ view: "history", limit: 20 }),
      buildInboxViewQuery({ view: "waiting", limit: 20 }),
    ];
    for (const q of unfilteredShapes) {
      const plan = (
        db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...(q.params as string[])) as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join("\n");
      expect(plan, `Query must not full-scan operator_requests:\n${q.sql}\nPLAN:\n${plan}`).not.toMatch(
        /\bSCAN (?:operator_requests|r)\b(?! USING (?:COVERING )?INDEX)/i,
      );
    }
  });
});

describe("unified inbox step 2: Explain more turn text", () => {
  it("tells the agent to rewrite the entry via update in markdown, keep it open, and reply briefly in chat", async () => {
    const asked = await askOperator({
      question: "Approve rollout to eu-west?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });

    const explained = await registry.explainOperatorRequest({
      requestId: asked.requestId,
      via: "in-app",
    });
    expect(explained).toEqual({ ok: true, explained: true });
    expect(deliveredTurns).toHaveLength(1);
    const turn = deliveredTurns[0];
    expect(turn.sessionKey).toBe(CREATOR_CHAT);
    expect(turn.input.text).toContain(asked.requestId);
    expect(turn.input.text).toContain("in the Arc app");
    expect(turn.input.text).toMatch(/not an answer/i);
    expect(turn.input.text).toMatch(/leave the entry open/i);
    expect(turn.input.text).toMatch(/`update`/);
    expect(turn.input.text).toMatch(/markdown/i);
    expect(turn.input.text).toMatch(/headings, lists, links/i);
    expect(turn.input.text).toMatch(/line or two in this chat/i);

    // Entry stays pending and the once-a-minute throttle remains intact.
    expect(getOperatorRequest(asked.requestId)?.status).toBe("pending");
    const throttled = await registry.explainOperatorRequest({
      requestId: asked.requestId,
      via: "in-app",
    });
    expect(throttled).toEqual({ ok: true, explained: false });
    expect(deliveredTurns).toHaveLength(1);
  });
});
