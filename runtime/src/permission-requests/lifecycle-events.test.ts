import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSION_REQUEST_WINDOW_MS } from "../canon/permission-requests.js";
import {
  configurePermissionRequests,
  PERMISSION_REQUEST_CHANGED_EVENT,
  raisePermissionRequest,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
  restorePendingPermissionRequests,
  settleExpiredRestoredPermissionRequests,
  subscribePermissionRequestEvents,
  type PermissionRequestLifecycleEvent,
  type PersistedPermissionRequestRecord,
} from "./registry.js";

describe("permission request lifecycle events and logging", () => {
  const infoLogs: string[] = [];
  const warnLogs: string[] = [];
  const events: PermissionRequestLifecycleEvent[] = [];
  let unsubscribe: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-27T17:00:00Z"));
    resetPermissionRequestsForTests();
    infoLogs.length = 0;
    warnLogs.length = 0;
    events.length = 0;
    configurePermissionRequests({
      describeAgent: async (id) => ({ id, name: id === "main" ? "Mai" : "Scout", sandboxed: false }),
      apply: async () => {},
      appendPassive: async () => {},
      deliverTurn: async () => {},
      log: {
        info: (message) => infoLogs.push(message),
        warn: (message) => warnLogs.push(message),
      },
    });
    unsubscribe = subscribePermissionRequestEvents((event) => events.push(event));
  });

  afterEach(() => {
    unsubscribe?.();
    unsubscribe = undefined;
    resetPermissionRequestsForTests();
    vi.useRealTimers();
  });

  it("exposes the canonical event name", () => {
    expect(PERMISSION_REQUEST_CHANGED_EVENT).toBe("permission.request.changed");
  });

  it("emits requested and logs a line by card id without leaking free-text reason or question", async () => {
    const secretReason = "TOP_SECRET_FREE_TEXT_REASON_12345";
    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "scout",
      change: { kind: "mode", mode: "everything" },
      reason: secretReason,
      sessionKey: "agent:main:main",
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) {
      return;
    }

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event: "requested",
      id: raised.record.id,
      request: {
        id: raised.record.id,
        status: "pending",
        sessionKey: "agent:main:main",
      },
    });

    const raisedLine = infoLogs.find((line) => line.includes(raised.record.id) && line.includes("raised"));
    expect(raisedLine).toBeTruthy();
    expect(raisedLine).toContain("kind=mode");
    expect(raisedLine).not.toContain(secretReason);
    expect(raisedLine).not.toContain(raised.record.question);
  });

  it("emits approved and denied and logs each outcome by card id", async () => {
    const first = await raisePermissionRequest({
      requesterId: "main",
      targetId: "scout",
      change: { kind: "mode", mode: "everything" },
      sessionKey: "agent:main:main",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }

    const approved = await resolvePermissionRequest({
      id: first.record.id,
      decision: "approve",
      resolvedBy: "operator",
      resolvedAsOperator: true,
    });
    expect(approved.ok).toBe(true);
    expect(events.at(-1)).toMatchObject({
      event: "approved",
      id: first.record.id,
      status: "approved",
      sessionKey: "agent:main:main",
    });
    expect(infoLogs.some((line) => line.includes(first.record.id) && line.includes("approved"))).toBe(true);

    const second = await raisePermissionRequest({
      requesterId: "main",
      targetId: "scout",
      change: { kind: "tools", allow: ["web_fetch"], deny: [] },
      sessionKey: "agent:main:main",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }

    const denied = await resolvePermissionRequest({
      id: second.record.id,
      decision: "deny",
      resolvedBy: "operator",
      resolvedAsOperator: true,
    });
    expect(denied.ok).toBe(true);
    expect(events.at(-1)).toMatchObject({
      event: "denied",
      id: second.record.id,
      status: "denied",
      sessionKey: "agent:main:main",
    });
    expect(infoLogs.some((line) => line.includes(second.record.id) && line.includes("denied"))).toBe(true);
  });

  it("emits expired and logs by card id when a waiting card times out or settles expired after restart", async () => {
    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "scout",
      change: { kind: "mode", mode: "everything" },
      sessionKey: "agent:main:main",
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) {
      return;
    }

    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_WINDOW_MS + 1);
    expect(events.at(-1)).toMatchObject({
      event: "expired",
      id: raised.record.id,
      status: "expired",
      sessionKey: "agent:main:main",
    });
    expect(infoLogs.some((line) => line.includes(raised.record.id) && line.includes("expired"))).toBe(true);

    // Restored expired card also logs and broadcasts expiry once settled.
    const now = Date.now();
    const persisted: PersistedPermissionRequestRecord = {
      ...raised.record,
      id: "req-restored-expired",
      status: "pending",
      createdAtMs: now - PERMISSION_REQUEST_WINDOW_MS - 10_000,
      expiresAtMs: now - 10_000,
    };
    resetPermissionRequestsForTests();
    configurePermissionRequests({
      describeAgent: async (id) => ({ id, name: id === "main" ? "Mai" : "Scout", sandboxed: false }),
      apply: async () => {},
      appendPassive: async () => {},
      deliverTurn: async () => {},
      store: { load: () => [persisted], save: () => {} },
      log: {
        info: (message) => infoLogs.push(message),
        warn: (message) => warnLogs.push(message),
      },
    });
    unsubscribe = subscribePermissionRequestEvents((event) => events.push(event));

    await restorePendingPermissionRequests(now);
    await settleExpiredRestoredPermissionRequests();
    expect(events.at(-1)).toMatchObject({
      event: "expired",
      id: "req-restored-expired",
      status: "expired",
    });
    expect(infoLogs.some((line) => line.includes("req-restored-expired") && line.includes("expired"))).toBe(true);
  });

  it("isolates a throwing listener and stops notifying after unsubscribe", async () => {
    const badUnsub = subscribePermissionRequestEvents(() => {
      throw new Error("listener boom");
    });
    unsubscribe?.();

    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "scout",
      change: { kind: "mode", mode: "everything" },
      sessionKey: "agent:main:main",
    });
    expect(raised.ok).toBe(true);
    expect(events).toHaveLength(0);
    badUnsub();
  });
});
