/**
 * Withdrawal lifecycle and attack tests for waiting permission requests:
 * ownership, race with operator answer / in-flight apply, repeat withdrawal,
 * persistence across restart, expiry boundary, and Inbox / messaging-channel
 * bell clearing.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PERMISSION_REQUEST_BELL_AFTER_MS,
  PERMISSION_REQUEST_PENDING_LIMIT,
  PERMISSION_REQUEST_WINDOW_MS,
} from "../canon/permission-requests.js";
import {
  clearOperatorChannelAdapters,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../channels/operator/registry.js";
import { installOperatorChatBridge, type OperatorChatBridge } from "../channels/operator/request-entries.js";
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
import { createFilePermissionRequestPendingStore, createPermissionRequestHost } from "./host.js";
import {
  configurePermissionRequests,
  getPermissionRequest,
  listPermissionRequests,
  PERMISSION_REQUEST_ENTRY_TYPE,
  raisePermissionRequest,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
  restorePendingPermissionRequests,
  subscribePermissionRequestEvents,
  withdrawPermissionRequest,
  type PermissionRequestAgent,
  type PermissionRequestHost,
  type PermissionRequestLifecycleEvent,
  type PermissionRequestRecord,
} from "./registry.js";

const AGENTS: Record<string, PermissionRequestAgent> = {
  main: { id: "main", name: "Nova", sandboxed: false },
  helper: { id: "helper", name: "Helper", sandboxed: false },
};

const EVERYTHING = { kind: "mode" as const, mode: "everything" as const };
const CHAT = "agent:main:aa:chat-1";
const OTHER_CHAT = "agent:main:aa:chat-2";

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeHost(options?: { store?: PermissionRequestHost["store"] }) {
  const host = {
    describeAgent: vi.fn(async (id: string): Promise<PermissionRequestAgent | null> => AGENTS[id] ?? null),
    apply: vi.fn(async (_record: PermissionRequestRecord): Promise<void> => {}),
    appendPassive: vi.fn(
      async (_params: Parameters<PermissionRequestHost["appendPassive"]>[0]): Promise<unknown> => undefined,
    ),
    deliverTurn: vi.fn(
      async (_params: Parameters<PermissionRequestHost["deliverTurn"]>[0]): Promise<unknown> => undefined,
    ),
    ringBell: vi.fn(async (_record: PermissionRequestRecord): Promise<unknown> => undefined),
    clearBell: vi.fn(async (_record: PermissionRequestRecord): Promise<unknown> => undefined),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...(options?.store ? { store: options.store } : {}),
  };
  return host satisfies PermissionRequestHost;
}

describe("withdrawing a waiting permission request", () => {
  let host: ReturnType<typeof makeHost>;
  const events: PermissionRequestLifecycleEvent[] = [];
  let unsub: (() => void) | undefined;
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-30T00:00:00.000Z"));
    resetPermissionRequestsForTests();
    events.length = 0;
    host = makeHost();
    configurePermissionRequests(host);
    unsub = subscribePermissionRequestEvents((event) => events.push(event));
  });

  afterEach(() => {
    unsub?.();
    unsub = undefined;
    resetPermissionRequestsForTests();
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("withdraws a waiting request from the asking session, emits withdrawn, records passive cardOnly entry, and stops timers", async () => {
    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: EVERYTHING,
      reason: "Needs full tools",
      sessionKey: CHAT,
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) {
      return;
    }

    const withdrawn = await withdrawPermissionRequest({
      id: raised.record.id,
      requesterId: "main",
      sessionKey: CHAT,
    });
    expect(withdrawn.ok).toBe(true);
    if (!withdrawn.ok) {
      return;
    }
    expect(withdrawn.alreadyWithdrawn).toBeUndefined();
    expect(withdrawn.record.status).toBe("withdrawn");
    expect(withdrawn.record.resolvedBy).toBe("main");
    expect(listPermissionRequests({ status: "pending" })).toEqual([]);
    expect(listPermissionRequests({ status: "withdrawn" }).map((r) => r.id)).toEqual([raised.record.id]);

    expect(events.at(-1)).toMatchObject({
      event: "withdrawn",
      id: raised.record.id,
      status: "withdrawn",
      sessionKey: CHAT,
    });
    expect(host.clearBell).toHaveBeenCalledWith(expect.objectContaining({ id: raised.record.id }), "withdrawn");
    expect(host.deliverTurn).not.toHaveBeenCalled();
    expect(host.appendPassive).toHaveBeenCalledTimes(2);
    expect(host.appendPassive).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionKey: CHAT,
        type: PERMISSION_REQUEST_ENTRY_TYPE,
        rollupKey: `${PERMISSION_REQUEST_ENTRY_TYPE}:${raised.record.id}`,
        idempotencyKey: `${PERMISSION_REQUEST_ENTRY_TYPE}:${raised.record.id}:withdrawn`,
        data: expect.objectContaining({
          event: "withdrawn",
          requestId: raised.record.id,
          cardOnly: true,
        }),
      }),
    );

    // Timers were cancelled: neither the bell nor expiry fires later.
    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_WINDOW_MS + PERMISSION_REQUEST_BELL_AFTER_MS);
    expect(host.ringBell).not.toHaveBeenCalled();
    expect(getPermissionRequest(raised.record.id)?.status).toBe("withdrawn");

    // A late operator Approve on a stale tab is refused plainly and never applies.
    const lateApprove = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(lateApprove.ok).toBe(false);
    if (!lateApprove.ok) {
      expect(lateApprove.reason).toContain("already withdrawn");
    }
    expect(host.apply).not.toHaveBeenCalled();
  });

  it("handles withdraw racing with approve (in-flight apply), deny, and reverse order cleanly", async () => {
    // 1. Approve is in flight (host.apply awaiting) -> withdraw reports applying and changes nothing.
    const applyGate = createDeferred();
    host.apply.mockImplementationOnce(async () => {
      await applyGate.promise;
    });
    const r1 = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: EVERYTHING,
      sessionKey: CHAT,
    });
    if (!r1.ok) {
      throw new Error(r1.reason);
    }

    const approvePromise = resolvePermissionRequest({ id: r1.record.id, decision: "approve", resolvedBy: "operator" });
    const duringApply = await withdrawPermissionRequest({ id: r1.record.id, requesterId: "main", sessionKey: CHAT });
    expect(duringApply).toMatchObject({ ok: false, code: "applying" });
    applyGate.resolve();
    expect((await approvePromise).ok).toBe(true);
    expect(getPermissionRequest(r1.record.id)?.status).toBe("approved");

    const afterApprove = await withdrawPermissionRequest({ id: r1.record.id, requesterId: "main", sessionKey: CHAT });
    expect(afterApprove).toMatchObject({ ok: false, code: "already_approved" });

    // 2. Deny starts first (awaiting clearBell) -> withdraw sees already_denied.
    const denyBellGate = createDeferred();
    host.clearBell.mockImplementationOnce(async () => {
      await denyBellGate.promise;
    });
    const r2 = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["web_fetch"] },
      sessionKey: CHAT,
    });
    if (!r2.ok) {
      throw new Error(r2.reason);
    }

    const denyPromise = resolvePermissionRequest({ id: r2.record.id, decision: "deny", resolvedBy: "operator" });
    const duringDeny = await withdrawPermissionRequest({ id: r2.record.id, requesterId: "main", sessionKey: CHAT });
    expect(duringDeny).toMatchObject({ ok: false, code: "already_denied" });
    denyBellGate.resolve();
    expect((await denyPromise).ok).toBe(true);
    expect(getPermissionRequest(r2.record.id)?.status).toBe("denied");

    // 3. Withdraw starts first (awaiting clearBell) -> concurrent approve is refused and host.apply never runs.
    const withdrawBellGate = createDeferred();
    host.clearBell.mockImplementationOnce(async () => {
      await withdrawBellGate.promise;
    });
    const r3 = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["browser"] },
      sessionKey: CHAT,
    });
    if (!r3.ok) {
      throw new Error(r3.reason);
    }

    const applyCountBefore = host.apply.mock.calls.length;
    const withdrawPromise = withdrawPermissionRequest({ id: r3.record.id, requesterId: "main", sessionKey: CHAT });
    const concurrentApprove = await resolvePermissionRequest({
      id: r3.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(concurrentApprove.ok).toBe(false);
    expect(host.apply).toHaveBeenCalledTimes(applyCountBefore);
    withdrawBellGate.resolve();
    expect((await withdrawPromise).ok).toBe(true);
    expect(getPermissionRequest(r3.record.id)?.status).toBe("withdrawn");
  });

  it("is idempotent when called twice in a row (sequential and parallel) with no duplicate side effects", async () => {
    const r1 = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: EVERYTHING,
      sessionKey: CHAT,
    });
    if (!r1.ok) {
      throw new Error(r1.reason);
    }
    host.clearBell.mockClear();
    host.appendPassive.mockClear();
    events.length = 0;

    const first = await withdrawPermissionRequest({ id: r1.record.id, requesterId: "main", sessionKey: CHAT });
    const second = await withdrawPermissionRequest({ id: r1.record.id, requesterId: "main", sessionKey: CHAT });
    expect(first).toMatchObject({ ok: true, record: { id: r1.record.id, status: "withdrawn" } });
    expect(second).toMatchObject({
      ok: true,
      alreadyWithdrawn: true,
      record: { id: r1.record.id, status: "withdrawn" },
    });
    expect(events.filter((e) => e.event === "withdrawn")).toHaveLength(1);
    expect(host.clearBell).toHaveBeenCalledTimes(1);
    expect(host.appendPassive).toHaveBeenCalledTimes(1);

    // Parallel identical withdraws also execute side effects once.
    const r2 = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["web_fetch"] },
      sessionKey: CHAT,
    });
    if (!r2.ok) {
      throw new Error(r2.reason);
    }
    host.clearBell.mockClear();
    host.appendPassive.mockClear();
    events.length = 0;

    const [p1, p2] = await Promise.all([
      withdrawPermissionRequest({ id: r2.record.id, requesterId: "main", sessionKey: CHAT }),
      withdrawPermissionRequest({ id: r2.record.id, requesterId: "main", sessionKey: CHAT }),
    ]);
    expect(p1.ok && p2.ok).toBe(true);
    expect([p1.ok && p1.alreadyWithdrawn, p2.ok && p2.alreadyWithdrawn].filter(Boolean)).toHaveLength(1);
    expect(events.filter((e) => e.event === "withdrawn")).toHaveLength(1);
    expect(host.clearBell).toHaveBeenCalledTimes(1);
    expect(host.appendPassive).toHaveBeenCalledTimes(1);
  });

  it("refuses another session, another agent, nearly-matching keys, missing sessionKey, and sessionless records identically", async () => {
    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: EVERYTHING,
      sessionKey: CHAT,
    });
    if (!raised.ok) {
      throw new Error(raised.reason);
    }
    const unknown = await withdrawPermissionRequest({ id: "does-not-exist", requesterId: "main", sessionKey: CHAT });
    expect(unknown).toMatchObject({ ok: false, code: "not_found" });

    for (const attempt of [
      { id: raised.record.id, requesterId: "main", sessionKey: OTHER_CHAT },
      { id: raised.record.id, requesterId: "main", sessionKey: CHAT.toUpperCase() },
      { id: raised.record.id, requesterId: "main", sessionKey: "" },
      { id: raised.record.id, requesterId: "main", sessionKey: undefined },
      { id: raised.record.id, requesterId: "helper", sessionKey: CHAT },
    ]) {
      expect(await withdrawPermissionRequest(attempt)).toEqual(unknown);
    }
    expect(getPermissionRequest(raised.record.id)?.status).toBe("pending");

    // A record with no sessionKey cannot be withdrawn by any session.
    const sessionless = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["web_fetch"] },
    });
    if (!sessionless.ok) {
      throw new Error(sessionless.reason);
    }
    expect(
      await withdrawPermissionRequest({ id: sessionless.record.id, requesterId: "main", sessionKey: CHAT }),
    ).toEqual(unknown);
    expect(getPermissionRequest(sessionless.record.id)?.status).toBe("pending");
  });

  it("persists withdrawal across restarts and settles lapsed restored requests as expired instead of withdrawn", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perm-withdraw-restart-"));
    tempDirs.push(dir);
    const store = createFilePermissionRequestPendingStore({ filePath: path.join(dir, "pending.json") });
    configurePermissionRequests(makeHost({ store }));

    const live = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: EVERYTHING,
      sessionKey: CHAT,
    });
    if (!live.ok) {
      throw new Error(live.reason);
    }

    // Restart while live -> restore -> withdraw -> remove from disk store.
    resetPermissionRequestsForTests();
    configurePermissionRequests(makeHost({ store }));
    expect(await restorePendingPermissionRequests()).toEqual({ restored: 1, expired: 0 });

    const withdrawn = await withdrawPermissionRequest({ id: live.record.id, requesterId: "main", sessionKey: CHAT });
    expect(withdrawn).toMatchObject({ ok: true, record: { id: live.record.id, status: "withdrawn" } });
    expect(store.load()).toEqual([]);

    // Second restart does not resurrect the withdrawn request.
    resetPermissionRequestsForTests();
    configurePermissionRequests(makeHost({ store }));
    expect(await restorePendingPermissionRequests()).toEqual({ restored: 0, expired: 0 });

    // A card that lapsed while the gateway was down settles as expired on withdraw, never withdrawn.
    const expiring = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["web_fetch"] },
      sessionKey: CHAT,
    });
    if (!expiring.ok) {
      throw new Error(expiring.reason);
    }
    resetPermissionRequestsForTests();
    vi.setSystemTime(Date.now() + PERMISSION_REQUEST_WINDOW_MS + 1_000);
    configurePermissionRequests(makeHost({ store }));
    expect(await restorePendingPermissionRequests()).toEqual({ restored: 0, expired: 1 });

    const lateWithdraw = await withdrawPermissionRequest({
      id: expiring.record.id,
      requesterId: "main",
      sessionKey: CHAT,
    });
    expect(lateWithdraw).toMatchObject({ ok: false, code: "already_expired" });
    expect(getPermissionRequest(expiring.record.id)?.status).toBe("expired");
  });

  it("clears a bell whose ringBell was already in flight when withdraw landed", async () => {
    const ringGate = createDeferred();
    host.ringBell.mockImplementationOnce(async () => {
      await ringGate.promise;
    });
    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: EVERYTHING,
      sessionKey: CHAT,
    });
    if (!raised.ok) {
      throw new Error(raised.reason);
    }

    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_BELL_AFTER_MS + 10);
    expect(host.ringBell).toHaveBeenCalledTimes(1);

    const withdrawn = await withdrawPermissionRequest({ id: raised.record.id, requesterId: "main", sessionKey: CHAT });
    expect(withdrawn.ok).toBe(true);
    expect(host.clearBell).toHaveBeenCalledTimes(1);

    const secondClear = createDeferred();
    host.clearBell.mockImplementationOnce(async () => {
      secondClear.resolve();
    });
    ringGate.resolve();
    await secondClear.promise;
    expect(host.clearBell).toHaveBeenCalledTimes(2);
    expect(host.clearBell).toHaveBeenLastCalledWith(expect.objectContaining({ id: raised.record.id }), "withdrawn");
  });

  it("lets the asking session re-ask for the same change right after withdrawing and frees its pending slot", async () => {
    const first = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: EVERYTHING,
      reason: "First ask",
      sessionKey: CHAT,
    });
    if (!first.ok) {
      throw new Error(first.reason);
    }
    expect((await withdrawPermissionRequest({ id: first.record.id, requesterId: "main", sessionKey: CHAT })).ok).toBe(
      true,
    );

    const reasked = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: EVERYTHING,
      reason: "Second ask",
      sessionKey: CHAT,
    });
    expect(reasked.ok).toBe(true);
    if (!reasked.ok) {
      return;
    }
    expect(reasked.deduplicated).toBe(false);
    expect(reasked.record.id).not.toBe(first.record.id);

    // Fill remaining slots to PERMISSION_REQUEST_PENDING_LIMIT, withdraw one, and verify a new ask succeeds.
    for (let i = 1; i < PERMISSION_REQUEST_PENDING_LIMIT; i += 1) {
      const filled = await raisePermissionRequest({
        requesterId: "main",
        targetId: "helper",
        change: { kind: "tools", allow: [`tool_${i}`] },
        reason: `Fill ${i}`,
        sessionKey: CHAT,
      });
      expect(filled.ok).toBe(true);
    }
    const atLimit = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["tool_over"] },
      reason: "Over limit",
      sessionKey: CHAT,
    });
    expect(atLimit.ok).toBe(false);

    expect((await withdrawPermissionRequest({ id: reasked.record.id, requesterId: "main", sessionKey: CHAT })).ok).toBe(
      true,
    );
    const afterSlotFreed = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["tool_after_withdraw"] },
      reason: "Slot freed",
      sessionKey: CHAT,
    });
    expect(afterSlotFreed.ok).toBe(true);
  });
});

describe("withdrawing a card whose bell stands in Inbox and a messaging channel", () => {
  let uninstallBridge: (() => void) | undefined;
  let edits: Array<Parameters<NonNullable<OperatorChatBridge["editMessage"]>>[0]> = [];
  let operatorTurns: Array<Parameters<OperatorChatBridge["deliverTurn"]>[0]> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-30T00:00:00.000Z"));
    setOrchestrationDbPathForTests(":memory:");
    resetPermissionRequestsForTests();
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    registerNotificationChannel(
      createWebUiNotificationChannel({ emitAlert: () => undefined, hasConnectedBrowser: () => false }),
    );
    setOperatorConfigReader(() => ({
      channels: { telegram: [{ chat_id: "tg-1" }] },
      routing: { default: ["in-app", "telegram"], normal: ["in-app", "telegram"] },
    }));
    setOperatorOutboundSender(async () => ({ ok: true, messageId: "m-tg-1", conversationId: "tg-1" }));
    edits = [];
    operatorTurns = [];
    uninstallBridge = installOperatorChatBridge({
      appendPassive: async () => undefined,
      deliverTurn: async (params) => {
        operatorTurns.push(params);
      },
      chatTitle: () => "Owner Chat",
      editMessage: async (params) => {
        edits.push(params);
        return true;
      },
    });
    const realHost = createPermissionRequestHost({
      appendSystemEntry: async () => undefined,
      deliverSystemSessionInput: async () => undefined,
      log: { info: () => {}, warn: () => {} },
    });
    configurePermissionRequests({
      ...realHost,
      describeAgent: async (id) => AGENTS[id] ?? null,
      apply: async () => {},
    });
  });

  afterEach(() => {
    uninstallBridge?.();
    uninstallBridge = undefined;
    stopOperatorDeadlineTimer();
    resetPermissionRequestsForTests();
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    setOperatorConfigReader(null);
    setOperatorOutboundSender(null);
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    vi.useRealTimers();
  });

  it("closes the Inbox row with withdrawn reason, edits the delivered messaging-channel copy, and sends no chat echo", async () => {
    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: EVERYTHING,
      reason: "Needs full tools",
      sessionKey: CHAT,
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) {
      return;
    }

    // Bell rings after 2 minutes -> Inbox row pending + Telegram message delivered.
    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_BELL_AFTER_MS + 100);
    const dedupeKey = `${PERMISSION_REQUEST_ENTRY_TYPE}:${raised.record.id}`;
    const before = getOrchestrationDb()
      .prepare("SELECT status, cancelReason FROM operator_requests WHERE dedupeKey = ? LIMIT 1")
      .get(dedupeKey) as { status: string; cancelReason: string | null } | undefined;
    expect(before).toEqual({ status: "pending", cancelReason: null });

    const withdrawn = await withdrawPermissionRequest({ id: raised.record.id, requesterId: "main", sessionKey: CHAT });
    expect(withdrawn.ok).toBe(true);

    const after = getOrchestrationDb()
      .prepare("SELECT status, cancelReason, noticeUnread FROM operator_requests WHERE dedupeKey = ? LIMIT 1")
      .get(dedupeKey) as { status: string; cancelReason: string | null; noticeUnread: number | null } | undefined;
    expect(after).toEqual({ status: "cancelled", cancelReason: "withdrawn by the asking chat", noticeUnread: 0 });
    expect(operatorTurns).toEqual([]);
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ channel: "telegram", conversationId: "tg-1", messageId: "m-tg-1" });
    expect(edits[0]?.text).toContain("⌛");
  });

  it("leaves an approved card's delivered messaging-channel copy untouched", async () => {
    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: EVERYTHING,
      reason: "Needs full tools",
      sessionKey: CHAT,
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) {
      return;
    }

    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_BELL_AFTER_MS + 100);
    const approved = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(approved.ok).toBe(true);

    const dedupeKey = `${PERMISSION_REQUEST_ENTRY_TYPE}:${raised.record.id}`;
    const after = getOrchestrationDb()
      .prepare("SELECT status, cancelReason, noticeUnread FROM operator_requests WHERE dedupeKey = ? LIMIT 1")
      .get(dedupeKey) as { status: string; cancelReason: string | null; noticeUnread: number | null } | undefined;
    expect(after).toEqual({ status: "cancelled", cancelReason: "answered on the card", noticeUnread: 0 });
    expect(edits).toEqual([]);
  });
});
