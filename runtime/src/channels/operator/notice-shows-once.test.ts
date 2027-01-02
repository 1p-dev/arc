import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { onArcChanged } from "../../arc-live/events.js";
import { retireLinesOfOpenEntries } from "../../gateway/payer-upgrade-notice/retired-lines.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../../notifications/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import type { InboxHeldReply } from "./inbox-conversation-contract.js";
import { queryInboxView } from "./inbox-query.js";
import {
  askOperator,
  claimOperatorRequestAction,
  clearOperatorChannelAdapters,
  dismissOperatorRequest,
  finaliseOperatorRequestAction,
  findOpenOperatorEntryByDedupeKey,
  getOperatorRequest,
  markOperatorNoticesRead,
  notifyOpenChat,
  notifyOperator,
  notifyRestoreSettings,
  notifySiteAssist,
  releaseOperatorRequestAction,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
  undoDismissOperatorRequest,
} from "./registry.js";
import { installOperatorChatBridge } from "./request-entries.js";

const CHAT_KEY = "agent:worker-a:aa:chat-1";

describe("show-once notices in the operator inbox", () => {
  beforeEach(() => {
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(":memory:");
    setPlayerOneDbPathForTests(":memory:");
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    registerNotificationChannel(
      createWebUiNotificationChannel({
        emitAlert: () => undefined,
        hasConnectedBrowser: () => false,
      }),
    );
    setOperatorConfigReader(null);
    setOperatorOutboundSender(null);
  });

  afterEach(() => {
    stopOperatorDeadlineTimer();
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    setOperatorConfigReader(null);
    setOperatorOutboundSender(null);
    closeOrchestrationDb();
    closePlayerOneDb();
  });

  it("moves Kind A, Kind B, and action notices to History on read, announces to other browsers, and honors Mark unread", async () => {
    const events: unknown[] = [];
    const off = onArcChanged((event) => {
      events.push(event);
    });
    try {
      // Kind A: notifyOperator (already cancelled, noticeUnread = 1).
      const kindA = await notifyOperator({
        message: "Build completed cleanly.",
        source: { kind: "agent", agentId: "worker-a", sessionKey: CHAT_KEY },
      });

      // Kind B: Arc's own pending notice with expectReply: false.
      const kindB = await askOperator({
        question: "Arc 4.2.9 is ready",
        context: "What changed in this release.",
        source: { kind: "system", id: "arc-update", label: "Arc", installationWide: true },
        expectReply: false,
        dedupeKey: "arc-update:test-429",
      });
      markOperatorNoticesRead([kindB.requestId], { unread: true });

      // Action notice from notifyOpenChat starts unread and settles on read.
      const openChat = await notifyOpenChat({
        message: "Try the new models",
        prompt: "Show me the new models.",
        agentId: "main",
      });
      expect(getOperatorRequest(openChat.requestId)?.unread).toBe(true);

      // Action notice from notifySiteAssist starts unread and settles on read.
      const siteAssist = await notifySiteAssist({
        message: "Set up voice",
        prompt: "Help me set up voice.",
      });
      expect(getOperatorRequest(siteAssist.requestId)?.unread).toBe(true);

      // Legacy action notice with noticeUnread = NULL still settles on read.
      const legacyShareJoined = await askOperator({
        question: 'You joined the share "Harbour".',
        source: { kind: "agent", agentId: "main", sessionKey: CHAT_KEY },
        expectReply: false,
        action: { kind: "open_path", path: "/chat/agent/main", label: "Open" },
        dedupeKey: "share-joined:share-1",
      });
      expect(getOperatorRequest(legacyShareJoined.requestId)?.unread).toBeUndefined();

      for (const id of [
        kindA.requestId,
        kindB.requestId,
        openChat.requestId,
        siteAssist.requestId,
        legacyShareJoined.requestId,
      ]) {
        events.length = 0;
        expect(markOperatorNoticesRead([id])).toEqual({ marked: 1 });
        expect(events).toContainEqual(expect.objectContaining({ what: "inbox", reason: "question" }));
      }

      expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toEqual([]);
      const historyIds = new Set(queryInboxView({ view: "history", recipient: "mine" }).requests.map((r) => r.id));
      expect(historyIds).toEqual(
        new Set([
          kindA.requestId,
          kindB.requestId,
          openChat.requestId,
          siteAssist.requestId,
          legacyShareJoined.requestId,
        ]),
      );

      const readKindB = getOperatorRequest(kindB.requestId);
      expect(readKindB).toMatchObject({
        status: "cancelled",
        cancelReason: "notice_read",
      });
      expect(readKindB?.unread).toBeUndefined();
      expect(readKindB?.readAt).toBeTruthy();

      // Mark unread on a read Kind B notice wins and brings it back into Waiting as unread.
      events.length = 0;
      expect(markOperatorNoticesRead([kindB.requestId], { unread: true })).toEqual({ marked: 1, skipped: [] });
      expect(events).toContainEqual(expect.objectContaining({ what: "inbox", reason: "question" }));
      expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests.map((r) => r.id)).toEqual([
        kindB.requestId,
      ]);
      expect(getOperatorRequest(kindB.requestId)?.unread).toBe(true);

      // Re-reading it moves it back to History.
      expect(markOperatorNoticesRead([kindB.requestId])).toEqual({ marked: 1 });
      expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toEqual([]);
    } finally {
      off();
    }
  });

  it("keeps unused action buttons working from History once read, and stops reuse once opened or dismissed", async () => {
    const nudge = await notifyOpenChat({
      message: "Explore memory spaces",
      prompt: "Explain memory spaces.",
      agentId: "main",
    });
    markOperatorNoticesRead([nudge.requestId]);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toEqual([]);

    // Claim, release on failure, claim again, and finalise from History.
    const firstClaim = claimOperatorRequestAction({ requestId: nudge.requestId });
    expect(firstClaim.ok).toBe(true);
    if (!firstClaim.ok) {
      throw new Error("expected first claim to succeed");
    }
    const { claimToken: firstLease } = firstClaim.claim;
    expect(releaseOperatorRequestAction({ requestId: nudge.requestId, claimToken: firstLease })).toEqual({
      ok: true,
    });

    const secondClaim = claimOperatorRequestAction({ requestId: nudge.requestId });
    expect(secondClaim.ok).toBe(true);
    if (!secondClaim.ok) {
      throw new Error("expected second claim to succeed");
    }
    const { claimToken: secondLease } = secondClaim.claim;
    expect(await finaliseOperatorRequestAction({ requestId: nudge.requestId, claimToken: secondLease })).toEqual({
      ok: true,
    });
    expect(getOperatorRequest(nudge.requestId)).toMatchObject({
      status: "cancelled",
      cancelReason: "action_opened",
    });

    // Once used, the button cannot be claimed again.
    expect(claimOperatorRequestAction({ requestId: nudge.requestId })).toEqual({
      ok: false,
      error: "not_pending",
    });

    // A dismissed action notice cannot be claimed from History.
    const dismissed = await notifyOpenChat({
      message: "Dismissed suggestion",
      prompt: "Skip me.",
      agentId: "main",
    });
    await dismissOperatorRequest({ requestId: dismissed.requestId, via: "in-app", undoWindowMs: 0 });
    expect(claimOperatorRequestAction({ requestId: dismissed.requestId })).toEqual({
      ok: false,
      error: "not_pending",
    });
  });

  it("keeps questions, Vault requests, job asks, share join requests, permission-card bells, and restore_settings in Waiting when read", async () => {
    const question = await askOperator({
      question: "Ship the patch now?",
      source: { kind: "agent", agentId: "worker-a", sessionKey: CHAT_KEY },
      options: ["Yes", "No"],
    });
    const vault = await askOperator({
      question: "Approve Vault key?",
      source: { kind: "agent", agentId: "worker-a", sessionKey: CHAT_KEY },
      expectReply: false,
      action: { kind: "open_path", path: "/admin/vault?request=vreq-1", label: "Review in Vault" },
      dedupeKey: "vault-access:vreq-1",
    });
    const jobAsk = await askOperator({
      question: "Job needs your decision",
      source: { kind: "job", jobId: "job-1" },
      expectReply: false,
      action: { kind: "open_path", path: "/jobs/job-1", label: "Open job" },
      dedupeKey: "job-alert:job-1",
    });
    markOperatorNoticesRead([jobAsk.requestId], { unread: true });

    const shareJoin = await askOperator({
      question: '1 request waits to join the share "Harbour".',
      source: { kind: "agent", agentId: "main", sessionKey: CHAT_KEY },
      expectReply: false,
      action: { kind: "open_path", path: "/chat/agent/main", label: "Review" },
      dedupeKey: "share-request:share-1",
    });
    markOperatorNoticesRead([shareJoin.requestId], { unread: true });

    const permBell = await askOperator({
      question: "Allow shell tool?",
      context: "Answer it on the card in the chat that asked.",
      source: { kind: "agent", agentId: "worker-a", sessionKey: CHAT_KEY },
      expectReply: false,
      dedupeKey: "permission-request:perm-1",
    });
    markOperatorNoticesRead([permBell.requestId], { unread: true });

    const restore = await notifyRestoreSettings({
      message: "Arc swapped your settings for a backup.",
      buttonLabel: "Restore my settings",
      dedupeKey: "restore-settings:boot-1",
    });
    expect(getOperatorRequest(restore.requestId)?.unread).toBe(true);

    const stayIds = [
      question.requestId,
      vault.requestId,
      jobAsk.requestId,
      shareJoin.requestId,
      permBell.requestId,
      restore.requestId,
    ];
    expect(markOperatorNoticesRead(stayIds)).toEqual({ marked: stayIds.length });

    const waitingIds = new Set(queryInboxView({ view: "waiting", recipient: "mine" }).requests.map((r) => r.id));
    expect(waitingIds).toEqual(new Set(stayIds));
    for (const id of stayIds) {
      const row = getOperatorRequest(id);
      expect(row).toMatchObject({ status: "pending" });
      expect(row?.unread).toBeUndefined();
      expect(row?.readAt).toBeTruthy();
    }
  });

  it("does not bring a read notice back through dedupe lookup or retired-line cleanup, and supports unopened dismiss with Undo", async () => {
    const key = "payer-upgrade:test-1";
    const payerNotice = await askOperator({
      question: "Who pays changed",
      context: "After this update:\n\n- the chat now goes back to its own account afterwards",
      source: { kind: "system", id: "payer-upgrade", label: "Arc", installationWide: true },
      expectReply: false,
      dedupeKey: key,
    });
    markOperatorNoticesRead([payerNotice.requestId], { unread: true });
    markOperatorNoticesRead([payerNotice.requestId]);

    expect(findOpenOperatorEntryByDedupeKey(key)).toBeUndefined();
    await retireLinesOfOpenEntries([key]);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toEqual([]);
    expect(getOperatorRequest(payerNotice.requestId)?.cancelReason).toBe("notice_read");

    // Unopened Kind A and Kind B notices can be dismissed with Undo and restored cleanly.
    const unopenedA = await notifyOperator({
      message: "Unopened notice",
      source: { kind: "agent", agentId: "worker-a", sessionKey: CHAT_KEY },
    });
    const dismissed = await dismissOperatorRequest({
      requestId: unopenedA.requestId,
      via: "in-app",
      undoWindowMs: 10_000,
    });
    expect(dismissed.ok).toBe(true);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toEqual([]);

    const undone = await undoDismissOperatorRequest({ requestId: unopenedA.requestId });
    expect(undone.ok).toBe(true);
    expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests.map((r) => r.id)).toEqual([
      unopenedA.requestId,
    ]);
    const stored = getOrchestrationDb()
      .prepare("SELECT status, noticeUnread FROM operator_requests WHERE id = ?")
      .get(unopenedA.requestId) as { status: string; noticeUnread: number | null };
    expect(stored).toEqual({ status: "cancelled", noticeUnread: 1 });
  });

  it("keeps a notice in Waiting while its reply is held (Reply not sent) or still waiting to go out", async () => {
    const heldNotice = await askOperator({
      question: "Notice with a held reply",
      source: { kind: "agent", agentId: "worker-a", sessionKey: CHAT_KEY },
      expectReply: false,
    });
    markOperatorNoticesRead([heldNotice.requestId], { unread: true });

    const waitingNotice = await askOperator({
      question: "Notice with a waiting reply",
      source: { kind: "agent", agentId: "worker-a", sessionKey: CHAT_KEY },
      expectReply: false,
    });
    markOperatorNoticesRead([waitingNotice.requestId], { unread: true });

    const settledWithHeld = await notifyOperator({
      message: "Settled notice with held reply",
      source: { kind: "agent", agentId: "worker-a", sessionKey: CHAT_KEY },
    });

    const nowIso = "2026-12-30T21:00:00.000Z";
    const heldMap = new Map<string, InboxHeldReply[]>([
      [
        heldNotice.requestId,
        [
          {
            deliveryId: "del-1",
            idempotencyKey: "reply-1",
            sessionKey: CHAT_KEY,
            kind: "reply",
            state: "held",
            words: "Please check this tomorrow.",
            fileNames: [],
            deliveryIssue: "Provider unavailable",
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
      ],
      [
        waitingNotice.requestId,
        [
          {
            deliveryId: "del-2",
            idempotencyKey: "reply-2",
            sessionKey: CHAT_KEY,
            kind: "reply",
            state: "waiting",
            words: "Waiting for cooldown.",
            fileNames: [],
            nextAttemptAt: "2026-12-30T21:10:00.000Z",
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
      ],
      [
        settledWithHeld.requestId,
        [
          {
            deliveryId: "del-3",
            idempotencyKey: "reply-3",
            sessionKey: CHAT_KEY,
            kind: "reply",
            state: "held",
            words: "Keep my words safe.",
            fileNames: [],
            deliveryIssue: "Provider unavailable",
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
      ],
    ]);

    const uninstall = installOperatorChatBridge({
      appendPassive: async () => undefined,
      deliverTurn: async () => undefined,
      chatTitle: () => undefined,
      listHeldReplies: (requestIds) => {
        if (!requestIds) {
          return heldMap;
        }
        const out = new Map<string, InboxHeldReply[]>();
        for (const id of requestIds) {
          const list = heldMap.get(id);
          if (list) {
            out.set(id, list);
          }
        }
        return out;
      },
    });
    try {
      markOperatorNoticesRead([heldNotice.requestId, waitingNotice.requestId, settledWithHeld.requestId]);

      const waitingIds = new Set(queryInboxView({ view: "waiting", recipient: "mine" }).requests.map((r) => r.id));
      expect(waitingIds).toEqual(new Set([heldNotice.requestId, waitingNotice.requestId, settledWithHeld.requestId]));
      const readHeld = getOperatorRequest(heldNotice.requestId);
      expect(readHeld).toMatchObject({ status: "pending" });
      expect(readHeld?.unread).toBeUndefined();
      const readWaiting = getOperatorRequest(waitingNotice.requestId);
      expect(readWaiting).toMatchObject({ status: "pending" });
      expect(readWaiting?.unread).toBeUndefined();
      expect(getOperatorRequest(settledWithHeld.requestId)).toMatchObject({ status: "cancelled", unread: true });

      // Once the held/waiting reply clears, opening the notice lets it leave Waiting for History.
      heldMap.clear();
      markOperatorNoticesRead([heldNotice.requestId, waitingNotice.requestId, settledWithHeld.requestId]);
      expect(queryInboxView({ view: "waiting", recipient: "mine" }).requests).toEqual([]);
      expect(new Set(queryInboxView({ view: "history", recipient: "mine" }).requests.map((r) => r.id))).toEqual(
        new Set([heldNotice.requestId, waitingNotice.requestId, settledWithHeld.requestId]),
      );
    } finally {
      uninstall();
    }
  });
});
