/**
 * The permission-request lifecycle (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9): an agent asks, a card waits in its
 * chat, and the operator's answer is applied as one change or not at all.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PERMISSION_REQUEST_BELL_AFTER_MS,
  PERMISSION_REQUEST_PENDING_LIMIT,
  PERMISSION_REQUEST_WINDOW_MS,
} from "../canon/permission-requests.js";
import {
  PERMISSION_REQUEST_ENTRY_TYPE,
  PermissionRequestStaleError,
  configurePermissionRequests,
  getPermissionRequest,
  listPermissionRequests,
  raisePermissionRequest,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
  restorePendingPermissionRequests,
  settleExpiredRestoredPermissionRequests,
  type PersistedPermissionRequestRecord,
  type PermissionRequestAgent,
  type PermissionRequestHost,
  type PermissionRequestPendingStore,
  type PermissionRequestRecord,
} from "./registry.js";

const AGENTS: Record<string, PermissionRequestAgent> = {
  main: { id: "main", name: "Nova", sandboxed: false },
  helper: { id: "helper", name: "Helper", sandboxed: false },
  website: { id: "website", name: "Website", sandboxed: true, ownerId: "main" },
  engram: { id: "engram", name: "Engram", sandboxed: false },
};

function makeHost() {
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
  };
  return host satisfies PermissionRequestHost;
}

const everything = { kind: "mode", mode: "everything" };

describe("raising a request", () => {
  let host: ReturnType<typeof makeHost>;

  beforeEach(() => {
    vi.useFakeTimers();
    resetPermissionRequestsForTests();
    host = makeHost();
    configurePermissionRequests(host);
  });

  afterEach(() => {
    resetPermissionRequestsForTests();
    vi.useRealTimers();
  });

  it("puts a card in the asking chat, kept out of the model's context, and waits", async () => {
    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: everything,
      reason: "Helper builds the site and needs npm and docker",
      sessionKey: "agent:main:main",
    });

    expect(raised.ok).toBe(true);
    const record = raised.ok ? raised.record : undefined;
    expect(record).toMatchObject({
      status: "pending",
      requesterId: "main",
      targetId: "helper",
      question: "Nova asks to let Helper use Everything",
      asked: "let Helper use Everything",
      expiresAtMs: Date.now() + PERMISSION_REQUEST_WINDOW_MS,
    });
    expect(host.appendPassive).toHaveBeenCalledTimes(1);
    expect(host.appendPassive).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:main",
        type: PERMISSION_REQUEST_ENTRY_TYPE,
        rollupKey: `${PERMISSION_REQUEST_ENTRY_TYPE}:${record?.id}`,
        data: expect.objectContaining({
          source: PERMISSION_REQUEST_ENTRY_TYPE,
          event: "requested",
          requestId: record?.id,
          question: "Nova asks to let Helper use Everything",
          targetId: "helper",
          change: { kind: "mode", mode: "everything" },
          reason: "Helper builds the site and needs npm and docker",
          cardOnly: true,
        }),
      }),
    );
    expect(host.apply).not.toHaveBeenCalled();
  });

  it("asks for the asking agent itself when it names no other", async () => {
    const raised = await raisePermissionRequest({
      requesterId: "helper",
      change: { kind: "tools", allow: ["web_fetch"] },
      reason: "read the docs",
    });

    expect(raised.ok && raised.record.targetId).toBe("helper");
    expect(raised.ok && raised.record.question).toBe("Helper asks to use web_fetch");
  });

  it("lets a sandboxed agent's owner ask on its behalf", async () => {
    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "website",
      change: { kind: "workspaces", share: ["ws-docs"] },
      reason: "answer questions from the product docs",
    });

    expect(raised.ok && raised.record.question).toBe("Nova asks to let Website read the ws-docs workspace");
  });

  it.each([
    [{ requesterId: "main", targetId: "nobody", change: everything }, "no agent"],
    [{ requesterId: "main", targetId: "engram", change: everything }, "Engram"],
    [{ requesterId: "main", targetId: "website", change: everything }, "sandboxed"],
    [{ requesterId: "main", targetId: "website", change: { kind: "tools", allow: ["exec"] } }, "sandboxed"],
    [{ requesterId: "main", targetId: "helper", change: { kind: "workspaces", share: ["ws-docs"] } }, "sandboxed"],
    [{ requesterId: "helper", targetId: "website", change: { kind: "workspaces", share: ["ws-docs"] } }, "owner"],
    [{ requesterId: "website", change: { kind: "sandbox-admin", enabled: true } }, "sandboxed agent"],
    [{ requesterId: "main", targetId: "helper", change: { kind: "mode", mode: "yolo" } }, "mode must be"],
  ])("refuses %j", async (input, reason) => {
    const raised = await raisePermissionRequest({ reason: "because", ...input });

    expect(raised.ok).toBe(false);
    expect(raised.ok ? "" : raised.reason).toContain(reason);
    expect(host.appendPassive).not.toHaveBeenCalled();
  });

  it("refuses what the gateway says cannot be asked for, before any card", async () => {
    configurePermissionRequests({ ...host, checkChange: async () => 'there is no tool "web_fetchh"' });

    const raised = await raisePermissionRequest({
      requesterId: "main",
      change: { kind: "tools", allow: ["web_fetchh"] },
      reason: "r",
      sessionKey: "s",
    });

    expect(raised.ok ? "" : raised.reason).toBe('there is no tool "web_fetchh"');
    expect(host.appendPassive).not.toHaveBeenCalled();
  });

  it("asks once for the same thing, however often the agent asks", async () => {
    const ask = (reason: string) =>
      raisePermissionRequest({ requesterId: "main", targetId: "helper", change: everything, reason, sessionKey: "s" });
    const first = await ask("a");
    const again = await ask("b");

    expect(again.ok && again.deduplicated).toBe(true);
    expect(again.ok && again.record.id).toBe(first.ok && first.record.id);
    expect(host.appendPassive).toHaveBeenCalledTimes(1);
  });

  it("keeps one agent to a handful of waiting requests", async () => {
    for (let index = 0; index < PERMISSION_REQUEST_PENDING_LIMIT; index++) {
      const raised = await raisePermissionRequest({
        requesterId: "main",
        targetId: "helper",
        change: { kind: "tools", allow: [`tool_${index}`] },
        reason: "r",
      });
      expect(raised.ok).toBe(true);
    }

    const over = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["one_more"] },
      reason: "r",
    });

    expect(over.ok).toBe(false);
    expect(over.ok ? "" : over.reason).toContain("waiting");
  });

  // Harness agents plan, decision 13: an agent's own MCP server is for itself and no other agent's list.
  const ownServer = {
    kind: "mcp-server",
    name: "gh",
    serverKind: "local",
    server: { command: "npx", args: ["gh-mcp"], env: { GH_API: "vault:{11111111-2222-4333-8444-555555555555}" } },
  };

  it("refuses an MCP server of its own for another agent, and asks nothing", async () => {
    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: ownServer,
      reason: "r",
      sessionKey: "s",
    });

    expect(raised.ok ? "" : raised.reason).toBe(
      "an agent adds MCP servers only for itself, never to another agent's list",
    );
    expect(host.appendPassive).not.toHaveBeenCalled();
    expect(listPermissionRequests()).toEqual([]);
  });

  it("puts an MCP server of its own to the operator when the agent asks for itself", async () => {
    const raised = await raisePermissionRequest({
      requesterId: "helper",
      change: ownServer,
      reason: "r",
      sessionKey: "s",
    });

    expect(raised.ok && raised.record.targetId).toBe("helper");
    expect(raised.ok && raised.record.question).toContain("to its own servers only");
  });
});

describe("answering a request", () => {
  let host: ReturnType<typeof makeHost>;

  beforeEach(() => {
    vi.useFakeTimers();
    resetPermissionRequestsForTests();
    host = makeHost();
    configurePermissionRequests(host);
  });

  afterEach(() => {
    resetPermissionRequestsForTests();
    vi.useRealTimers();
  });

  async function raise() {
    const raised = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: everything,
      reason: "r",
      sessionKey: "agent:main:main",
    });
    if (!raised.ok) {
      throw new Error(raised.reason);
    }
    return raised.record;
  }

  it("applies the change on Approve and tells the asking agent to carry on", async () => {
    const record = await raise();

    const resolved = await resolvePermissionRequest({ id: record.id, decision: "approve", resolvedBy: "operator" });

    expect(resolved.ok).toBe(true);
    expect(host.apply).toHaveBeenCalledTimes(1);
    expect(host.apply).toHaveBeenCalledWith(expect.objectContaining({ id: record.id, targetId: "helper" }), {
      byOperator: false,
    });
    expect(getPermissionRequest(record.id)?.status).toBe("approved");
    expect(host.deliverTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:main",
        steerMode: "defer",
        input: expect.objectContaining({
          type: PERMISSION_REQUEST_ENTRY_TYPE,
          text: "The operator approved your request: Helper can now use Everything. Continue the task.",
          rollupKey: `${PERMISSION_REQUEST_ENTRY_TYPE}:${record.id}`,
          data: expect.objectContaining({ event: "approved", requestId: record.id }),
        }),
      }),
    );
    expect(host.clearBell).toHaveBeenCalled();
  });

  it("changes nothing and stays open when the change cannot be applied", async () => {
    const record = await raise();
    host.apply.mockRejectedValueOnce(new Error("Helper has a custom tool policy; change it on its Tools tab."));

    const resolved = await resolvePermissionRequest({ id: record.id, decision: "approve", resolvedBy: "operator" });

    expect(resolved.ok).toBe(false);
    expect(resolved.ok ? "" : resolved.reason).toContain("custom tool policy");
    expect(getPermissionRequest(record.id)?.status).toBe("pending");
    expect(host.deliverTurn).not.toHaveBeenCalled();
  });

  // A-1201: a card whose terms no longer hold says so, so the page can drop Allow and tell the operator why.
  it("marks a refusal as stale only when the change no longer matches the card", async () => {
    const record = await raise();
    host.apply.mockRejectedValueOnce(
      new PermissionRequestStaleError("Nothing was changed: billing changed. Ask again.", "billing"),
    );
    const stale = await resolvePermissionRequest({ id: record.id, decision: "approve", resolvedBy: "operator" });
    expect(stale).toMatchObject({ ok: false, stale: "billing" });
    host.apply.mockRejectedValueOnce(new PermissionRequestStaleError("Nothing was changed: uses changed.", "uses"));
    const uses = await resolvePermissionRequest({ id: record.id, decision: "approve", resolvedBy: "operator" });
    expect(uses).toMatchObject({ ok: false, stale: "uses" });
    expect(getPermissionRequest(record.id)?.status).toBe("pending");

    host.apply.mockRejectedValueOnce(new Error("Helper has a custom tool policy; change it on its Tools tab."));
    const other = await resolvePermissionRequest({ id: record.id, decision: "approve", resolvedBy: "operator" });
    expect(other.ok).toBe(false);
    expect("stale" in other).toBe(false);
  });

  it("says a long change is still being applied when answered again, and gives a card whose window closed meanwhile a short while", async () => {
    const record = await raise();
    let finish: (error?: Error) => void = () => {};
    host.apply.mockImplementationOnce(
      () => new Promise<void>((resolve, reject) => (finish = (error) => (error ? reject(error) : resolve()))),
    );

    const first = resolvePermissionRequest({ id: record.id, decision: "approve", resolvedBy: "operator" });
    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_WINDOW_MS + 1);
    const again = await resolvePermissionRequest({ id: record.id, decision: "approve", resolvedBy: "operator" });
    expect(again).toMatchObject({ ok: false, reason: "This answer is still being applied. Try again in a moment." });
    // The window passed while it ran, and the expiry let it finish.
    expect(getPermissionRequest(record.id)?.status).toBe("pending");

    finish(new Error("Nothing was deleted: the Trash changed since this was asked. Ask again."));
    expect(await first).toMatchObject({ ok: false });
    expect(getPermissionRequest(record.id)?.status).toBe("pending");
    await vi.advanceTimersByTimeAsync(2 * 60 * 1000 + 1);
    expect(getPermissionRequest(record.id)?.status).toBe("expired");
  });

  it("changes nothing on Deny, and says so", async () => {
    const record = await raise();

    const resolved = await resolvePermissionRequest({ id: record.id, decision: "deny", resolvedBy: "operator" });

    expect(resolved.ok).toBe(true);
    expect(host.apply).not.toHaveBeenCalled();
    expect(getPermissionRequest(record.id)?.status).toBe("denied");
    expect(host.deliverTurn.mock.calls[0]?.[0]).toMatchObject({
      input: { text: expect.stringContaining("Nothing changed"), data: expect.objectContaining({ event: "denied" }) },
    });
  });

  it("answers each request once", async () => {
    const record = await raise();
    await resolvePermissionRequest({ id: record.id, decision: "deny", resolvedBy: "operator" });

    const again = await resolvePermissionRequest({ id: record.id, decision: "approve", resolvedBy: "operator" });

    expect(again.ok).toBe(false);
    expect(host.apply).not.toHaveBeenCalled();
    expect((await resolvePermissionRequest({ id: "nope", decision: "approve", resolvedBy: "x" })).ok).toBe(false);
  });

  it("expires unanswered, changing nothing, and tells the asking agent", async () => {
    const record = await raise();

    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_WINDOW_MS + 1);

    expect(getPermissionRequest(record.id)?.status).toBe("expired");
    expect(host.deliverTurn.mock.calls[0]?.[0]).toMatchObject({
      input: { data: expect.objectContaining({ event: "expired" }) },
    });
    const late = await resolvePermissionRequest({ id: record.id, decision: "approve", resolvedBy: "operator" });
    expect(late.ok).toBe(false);
    expect(host.apply).not.toHaveBeenCalled();
  });

  it("rings the bell only for a card still waiting after two minutes", async () => {
    const waiting = await raise();
    const answered = await raisePermissionRequest({
      requesterId: "main",
      targetId: "helper",
      change: { kind: "tools", allow: ["web_fetch"] },
      reason: "r",
    });
    if (!answered.ok) {
      throw new Error(answered.reason);
    }
    await resolvePermissionRequest({ id: answered.record.id, decision: "deny", resolvedBy: "operator" });

    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_BELL_AFTER_MS - 1);
    expect(host.ringBell).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);

    expect(host.ringBell).toHaveBeenCalledTimes(1);
    expect(host.ringBell).toHaveBeenCalledWith(expect.objectContaining({ id: waiting.id }));
  });

  it("lists what is waiting, newest first", async () => {
    const first = await raise();
    await vi.advanceTimersByTimeAsync(10);
    const second = await raisePermissionRequest({
      requesterId: "helper",
      change: { kind: "tools", allow: ["web_fetch"] },
      reason: "r",
    });

    expect(listPermissionRequests({ status: "pending" }).map((record) => record.id)).toEqual([
      second.ok ? second.record.id : "",
      first.id,
    ]);
  });
});

describe("persisting pending requests across restarts", () => {
  function makeMemoryStore(): PermissionRequestPendingStore & {
    snapshot: PersistedPermissionRequestRecord[];
    clearCalls: number;
  } {
    const store = {
      snapshot: [] as PersistedPermissionRequestRecord[],
      clearCalls: 0,
      load: () => structuredClone(store.snapshot),
      save: (pending: readonly PersistedPermissionRequestRecord[]) => {
        store.snapshot = structuredClone([...pending]);
      },
      clear: () => {
        store.clearCalls += 1;
        store.snapshot = [];
      },
    };
    return store;
  }

  function makePersistentHost(store: PermissionRequestPendingStore) {
    const base = makeHost();
    return {
      ...base,
      store,
      log: { warn: vi.fn(), error: vi.fn() },
    };
  }

  const projectPoolChange = {
    kind: "pool-assign" as const,
    poolId: "g1",
    poolName: "G1",
    payerSummary: "G1 (g1)",
    targetKind: "project" as const,
    targetId: "proj-local-one",
    coversChildren: true,
    projectId: "proj-local-one",
    projectName: "Example Org",
    defaultPoolId: "g1",
    allowedPools: ["g1"],
    allowedPoolNames: { g1: "G1" },
    allowedPoolPayers: { g1: "G1 (g1)" },
    previousAllowedPools: ["default"],
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T08:00:00.000Z"));
    resetPermissionRequestsForTests();
  });

  afterEach(() => {
    resetPermissionRequestsForTests();
    vi.useRealTimers();
  });

  it("keeps a live request answerable after a restart, re-arms timers, and applies once, never twice", async () => {
    const store = makeMemoryStore();
    const hostBefore = makePersistentHost(store);
    configurePermissionRequests(hostBefore);

    const raised = await raisePermissionRequest({
      requesterId: "main",
      change: projectPoolChange,
      reason: "Set Example Org to G1",
      sessionKey: "agent:main:aa:local-one",
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) {
      throw new Error(raised.reason);
    }
    expect(store.snapshot).toHaveLength(1);
    expect(store.snapshot[0]?.id).toBe(raised.record.id);

    // Gateway restarts 15 minutes later (still within the 30-minute window).
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    resetPermissionRequestsForTests();

    const hostAfter = makePersistentHost(store);
    configurePermissionRequests(hostAfter);
    const restored = await restorePendingPermissionRequests();
    expect(restored).toEqual({ restored: 1, expired: 0 });
    expect(listPermissionRequests({ status: "pending" }).map((r) => r.id)).toEqual([raised.record.id]);

    // Approving after restart applies once and clears the persisted pending store immediately.
    const approved = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(approved.ok).toBe(true);
    expect(hostAfter.apply).toHaveBeenCalledTimes(1);
    expect(store.snapshot).toEqual([]);
    expect(hostAfter.deliverTurn).toHaveBeenCalledTimes(1);
    expect(hostAfter.deliverTurn.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: "agent:main:aa:local-one",
      input: { data: expect.objectContaining({ event: "approved", requestId: raised.record.id }) },
    });

    // A duplicate resolve in the same process does not re-apply.
    const duplicate = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(duplicate.ok).toBe(false);
    expect(hostAfter.apply).toHaveBeenCalledTimes(1);

    // A second restart finds nothing pending and refuses any replay.
    resetPermissionRequestsForTests();
    const hostThird = makePersistentHost(store);
    configurePermissionRequests(hostThird);
    expect(await restorePendingPermissionRequests()).toEqual({ restored: 0, expired: 0 });
    const afterSecondRestart = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(afterSecondRestart.ok).toBe(false);
    expect(hostThird.apply).not.toHaveBeenCalled();
  });

  it.each([
    ["one whose link the operator gave stays so", { operatorGaveLink: true as const }, true],
    ["one that does not say so is not taken for one", {}, undefined],
  ])("keeps across a restart whether the operator gave its link: %s", async (_name, raisedFrom, expected) => {
    const store = makeMemoryStore();
    configurePermissionRequests(makePersistentHost(store));
    await raisePermissionRequest({
      requesterId: "main",
      change: projectPoolChange,
      reason: "Set Example Org to G1",
      sessionKey: "agent:main:aa:local-one",
      ...raisedFrom,
    });
    resetPermissionRequestsForTests();
    const hostAfter = makePersistentHost(store);
    configurePermissionRequests(hostAfter);
    await restorePendingPermissionRequests();
    const [restored] = listPermissionRequests({ status: "pending" });
    expect(restored?.operatorGaveLink).toBe(expected);
    await resolvePermissionRequest({
      id: restored?.id ?? "",
      decision: "approve",
      resolvedBy: "operator",
      resolvedAsOperator: true,
    });
    expect(hostAfter.apply).toHaveBeenCalledWith(expect.objectContaining({ id: restored?.id }), { byOperator: true });
  });

  it("re-arms the expiry and bell timers on restore so an unanswered request still notifies the chat", async () => {
    const store = makeMemoryStore();
    configurePermissionRequests(makePersistentHost(store));

    const raised = await raisePermissionRequest({
      requesterId: "main",
      change: projectPoolChange,
      reason: "Set Example Org to G1",
      sessionKey: "agent:main:aa:local-one",
    });
    if (!raised.ok) {
      throw new Error(raised.reason);
    }

    // Restart 30 seconds after raising (before the 2-minute bell and 30-minute expiry).
    await vi.advanceTimersByTimeAsync(30 * 1000);
    resetPermissionRequestsForTests();

    const hostAfter = makePersistentHost(store);
    configurePermissionRequests(hostAfter);
    expect(await restorePendingPermissionRequests()).toEqual({ restored: 1, expired: 0 });

    // Bell fires at the remaining ~90s.
    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_BELL_AFTER_MS - 30 * 1000 + 1);
    expect(hostAfter.ringBell).toHaveBeenCalledTimes(1);

    // Expiry fires at the remaining window and delivers event="expired" to the chat.
    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_WINDOW_MS - PERMISSION_REQUEST_BELL_AFTER_MS + 1);
    expect(getPermissionRequest(raised.record.id)?.status).toBe("expired");
    expect(store.snapshot).toEqual([]);
    expect(hostAfter.deliverTurn).toHaveBeenCalledTimes(1);
    expect(hostAfter.deliverTurn.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: "agent:main:aa:local-one",
      idempotencyKey: `permission-request:${raised.record.id}:expired`,
      input: { data: expect.objectContaining({ event: "expired", requestId: raised.record.id }) },
    });
  });

  it("settles a request that expired while the gateway was down with event='expired' and refuses late approval", async () => {
    const store = makeMemoryStore();
    configurePermissionRequests(makePersistentHost(store));

    const raised = await raisePermissionRequest({
      requesterId: "main",
      change: projectPoolChange,
      reason: "Set Example Org to G1",
      sessionKey: "agent:main:aa:local-one",
    });
    if (!raised.ok) {
      throw new Error(raised.reason);
    }

    // Gateway shuts down before expiry and stays down past the 30-minute window.
    resetPermissionRequestsForTests();
    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_WINDOW_MS + 5 * 60 * 1000);

    const hostAfter = makePersistentHost(store);
    configurePermissionRequests(hostAfter);
    expect(await restorePendingPermissionRequests()).toEqual({ restored: 0, expired: 1 });
    expect(listPermissionRequests({ status: "pending" })).toEqual([]);

    const settled = await settleExpiredRestoredPermissionRequests();
    expect(settled).toBe(1);
    expect(getPermissionRequest(raised.record.id)?.status).toBe("expired");
    expect(store.snapshot).toEqual([]);
    expect(hostAfter.clearBell).toHaveBeenCalledTimes(1);
    expect(hostAfter.deliverTurn).toHaveBeenCalledTimes(1);
    expect(hostAfter.deliverTurn.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: "agent:main:aa:local-one",
      idempotencyKey: `permission-request:${raised.record.id}:expired`,
      input: { data: expect.objectContaining({ event: "expired", requestId: raised.record.id }) },
    });

    // Late approval after expiry refuses without calling host.apply.
    const late = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(late.ok).toBe(false);
    expect(hostAfter.apply).not.toHaveBeenCalled();

    // Settling again is a no-op (no duplicate turn).
    expect(await settleExpiredRestoredPermissionRequests()).toBe(0);
    expect(hostAfter.deliverTurn).toHaveBeenCalledTimes(1);
  });

  it("refuses an early approval click that races ahead of boot expiry settlement without applying", async () => {
    const store = makeMemoryStore();
    configurePermissionRequests(makePersistentHost(store));

    const raised = await raisePermissionRequest({
      requesterId: "main",
      change: projectPoolChange,
      reason: "Set Example Org to G1",
      sessionKey: "agent:main:aa:local-one",
    });
    if (!raised.ok) {
      throw new Error(raised.reason);
    }

    // Gateway shuts down before expiry and restarts after the window closed.
    resetPermissionRequestsForTests();
    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_WINDOW_MS + 1000);

    const hostAfter = makePersistentHost(store);
    configurePermissionRequests(hostAfter);
    expect(await restorePendingPermissionRequests()).toEqual({ restored: 0, expired: 1 });

    // Approval arrives before boot settle job runs -> refused, settled as expired once, apply never called.
    const raced = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(raced.ok).toBe(false);
    expect(hostAfter.apply).not.toHaveBeenCalled();
    expect(getPermissionRequest(raised.record.id)?.status).toBe("expired");
    expect(store.snapshot).toEqual([]);
    expect(hostAfter.deliverTurn).toHaveBeenCalledTimes(1);
    expect(await settleExpiredRestoredPermissionRequests()).toBe(0);
  });

  it("drops tampered, non-pending, invalid-change, protected-target, and unclamped records on restore (F1, M11, M12)", async () => {
    const store = makeMemoryStore();
    configurePermissionRequests(makePersistentHost(store));
    const raised = await raisePermissionRequest({
      requesterId: "main",
      change: { kind: "tools", allow: ["read"], deny: [] },
      reason: "Read files",
      sessionKey: "agent:main:chat-1",
    });
    if (!raised.ok) {
      throw new Error(raised.reason);
    }
    const baseValid = structuredClone(raised.record);
    resetPermissionRequestsForTests();

    // P2: real card ("Nova asks to use read") with disk change swapped to mode everything -> dropped on mismatch.
    const swappedChange = {
      ...structuredClone(baseValid),
      id: "swapped-change",
      change: { kind: "mode", mode: "everything" },
    } as unknown as PersistedPermissionRequestRecord;

    // N2: record where ONLY question was tampered (asked, change, and names still match) -> dropped.
    const questionOnlyTampered = {
      ...structuredClone(baseValid),
      id: "question-only-tampered",
      question: "Nova asks for something harmless",
    };

    // P3: planted record targeting protected agent engram -> dropped by raise checks.
    const engramTarget = {
      ...structuredClone(baseValid),
      id: "engram-target",
      targetId: "engram",
      targetName: "Engram",
      question: "Nova asks to let Engram use read",
      asked: "let Engram use read",
    } as unknown as PersistedPermissionRequestRecord;

    // P5: unclamped 20-day window and future-dated createdAtMs -> dropped.
    const twentyDays = {
      ...structuredClone(baseValid),
      id: "twenty-days",
      expiresAtMs: baseValid.createdAtMs + 20 * 24 * 60 * 60 * 1000,
    };
    const futureCreated = {
      ...structuredClone(baseValid),
      id: "future-created",
      createdAtMs: Date.now() + 60_000,
      expiresAtMs: Date.now() + 60_000 + PERMISSION_REQUEST_WINDOW_MS,
    };

    // M11: otherwise completely valid record with non-pending status -> dropped.
    const alreadyApproved = {
      ...structuredClone(baseValid),
      id: "already-approved",
      status: "approved",
    } as unknown as PersistedPermissionRequestRecord;

    // M12: record with all fields populated and ONLY an invalid change -> dropped by normalizePermissionRequestChange.
    const invalidChangeOnly = {
      ...structuredClone(baseValid),
      id: "invalid-change-only",
      change: { kind: "mode", mode: "bogus-mode" },
    } as unknown as PersistedPermissionRequestRecord;

    store.snapshot = [
      swappedChange,
      questionOnlyTampered,
      engramTarget,
      twentyDays,
      futureCreated,
      alreadyApproved,
      invalidChangeOnly,
      baseValid,
    ];

    const hostAfter = makePersistentHost(store);
    configurePermissionRequests(hostAfter);

    expect(await restorePendingPermissionRequests()).toEqual({ restored: 1, expired: 0 });
    expect(listPermissionRequests({ status: "pending" }).map((r) => r.id)).toEqual([baseValid.id]);
    expect(store.snapshot.map((r) => r.id)).toEqual([baseValid.id]);

    // Also verify checkChange refusal on restore drops the record.
    resetPermissionRequestsForTests();
    const refusingHost = {
      ...makePersistentHost(store),
      checkChange: vi.fn(async () => "no longer allowed"),
    };
    configurePermissionRequests(refusingHost);
    expect(await restorePendingPermissionRequests()).toEqual({ restored: 0, expired: 0 });
    expect(store.snapshot).toEqual([]);
  });

  it("fails closed by clearing the persisted store if settlement save throws after host.apply (F2 / P4)", async () => {
    const store = makeMemoryStore();
    configurePermissionRequests(makePersistentHost(store));

    const raised = await raisePermissionRequest({
      requesterId: "main",
      change: projectPoolChange,
      reason: "Set Example Org to G1",
      sessionKey: "agent:main:aa:local-one",
    });
    if (!raised.ok) {
      throw new Error(raised.reason);
    }

    const hostAfter = makePersistentHost(store);
    let saveCalls = 0;
    const failingStore: PermissionRequestPendingStore = {
      load: () => store.load(),
      save: (pending) => {
        saveCalls += 1;
        // Let the pre-apply `applying: true` mark succeed, then fail the post-apply settlement save with ENOSPC.
        if (saveCalls === 2) {
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }
        store.save(pending);
      },
      clear: () => store.clear?.(),
    };
    hostAfter.store = failingStore;
    configurePermissionRequests(hostAfter);

    const approved = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(approved.ok).toBe(true);
    expect(hostAfter.apply).toHaveBeenCalledTimes(1);
    expect(store.clearCalls).toBe(1);
    expect(store.snapshot).toEqual([]);
    expect(hostAfter.log.error).toHaveBeenCalledTimes(1);

    // Next boot restores 0 pending and refuses any replay.
    resetPermissionRequestsForTests();
    const hostNext = makePersistentHost(store);
    configurePermissionRequests(hostNext);
    expect(await restorePendingPermissionRequests()).toEqual({ restored: 0, expired: 0 });
    const replay = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(replay.ok).toBe(false);
    expect(hostNext.apply).not.toHaveBeenCalled();
  });

  it("commits settlement before async bell/turn delivery so a crash mid-delivery never replays apply (M1)", async () => {
    const store = makeMemoryStore();
    configurePermissionRequests(makePersistentHost(store));

    const raised = await raisePermissionRequest({
      requesterId: "main",
      change: projectPoolChange,
      reason: "Set Example Org to G1",
      sessionKey: "agent:main:aa:local-one",
    });
    if (!raised.ok) {
      throw new Error(raised.reason);
    }

    const hostBeforeCrash = makePersistentHost(store);
    let releaseClearBell: (() => void) | undefined;
    hostBeforeCrash.clearBell = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseClearBell = resolve;
        }),
    );
    configurePermissionRequests(hostBeforeCrash);

    // Start approval: host.apply completes, then resolvePermissionRequest hangs inside clearBell.
    const approvePromise = resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(hostBeforeCrash.clearBell).toHaveBeenCalledTimes(1);
    expect(hostBeforeCrash.apply).toHaveBeenCalledTimes(1);
    expect(store.snapshot).toEqual([]);

    // Crash and restart while clearBell is still pending.
    resetPermissionRequestsForTests();
    const hostAfterCrash = makePersistentHost(store);
    configurePermissionRequests(hostAfterCrash);
    expect(await restorePendingPermissionRequests()).toEqual({ restored: 0, expired: 0 });
    expect(listPermissionRequests({ status: "pending" })).toEqual([]);

    const replay = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(replay.ok).toBe(false);
    expect(hostAfterCrash.apply).not.toHaveBeenCalled();

    releaseClearBell?.();
    await approvePromise;
  });

  it("persists an applying mark before host.apply and restores a mid-apply crash as expired, never pending (F3 / P1)", async () => {
    const store = makeMemoryStore();
    configurePermissionRequests(makePersistentHost(store));

    const raised = await raisePermissionRequest({
      requesterId: "main",
      change: projectPoolChange,
      reason: "Set Example Org to G1",
      sessionKey: "agent:main:aa:local-one",
    });
    if (!raised.ok) {
      throw new Error(raised.reason);
    }

    const hostCrashing = makePersistentHost(store);
    let releaseApply: (() => void) | undefined;
    hostCrashing.apply = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseApply = resolve;
        }),
    );
    configurePermissionRequests(hostCrashing);

    const approvePromise = resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(hostCrashing.apply).toHaveBeenCalledTimes(1);
    expect(store.snapshot).toHaveLength(1);
    expect(store.snapshot[0]?.applying).toBe(true);

    // Crash mid-apply and restart before the window closes.
    resetPermissionRequestsForTests();
    const hostAfterCrash = makePersistentHost(store);
    configurePermissionRequests(hostAfterCrash);
    expect(await restorePendingPermissionRequests()).toEqual({ restored: 0, expired: 1 });
    expect(listPermissionRequests({ status: "pending" })).toEqual([]);

    // Second Approve is refused and settles as expired with an interrupted/ask-again message.
    const secondApprove = await resolvePermissionRequest({
      id: raised.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(secondApprove.ok).toBe(false);
    if (!secondApprove.ok) {
      expect(secondApprove.reason).toMatch(/interrupted/i);
      expect(secondApprove.reason).toMatch(/ask again/i);
    }
    expect(hostAfterCrash.apply).not.toHaveBeenCalled();
    expect(hostAfterCrash.deliverTurn).toHaveBeenCalledTimes(1);
    expect(hostAfterCrash.deliverTurn.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: "agent:main:aa:local-one",
      input: {
        text: expect.stringMatching(/interrupted.*ask again/i),
        data: expect.objectContaining({ event: "expired", requestId: raised.record.id }),
      },
    });
    expect(store.snapshot).toEqual([]);

    // Also verify boot settle settles a crashed mid-apply record cleanly when no click races ahead.
    const interruptedSnapshot = [{ ...structuredClone(raised.record), id: "req-interrupted-boot", applying: true }];
    store.snapshot = interruptedSnapshot;
    resetPermissionRequestsForTests();
    const hostBootSettle = makePersistentHost(store);
    configurePermissionRequests(hostBootSettle);
    expect(await restorePendingPermissionRequests()).toEqual({ restored: 0, expired: 1 });
    expect(await settleExpiredRestoredPermissionRequests()).toBe(1);
    expect(hostBootSettle.deliverTurn).toHaveBeenCalledTimes(1);
    expect(hostBootSettle.deliverTurn.mock.calls[0]?.[0]).toMatchObject({
      input: {
        text: expect.stringMatching(/interrupted.*ask again/i),
        data: expect.objectContaining({ event: "expired", requestId: "req-interrupted-boot" }),
      },
    });
    expect(store.snapshot).toEqual([]);

    // Unblock the old hung promise cleanly.
    releaseApply?.();
    await approvePromise;
  });

  it("does not deduplicate a fresh request against an expired-on-restore record (M8) and skips non-pending records in boot settle (M10)", async () => {
    const store = makeMemoryStore();
    configurePermissionRequests(makePersistentHost(store));

    const first = await raisePermissionRequest({
      requesterId: "main",
      change: projectPoolChange,
      reason: "Set Example Org to G1",
      sessionKey: "agent:main:aa:local-one",
    });
    if (!first.ok) {
      throw new Error(first.reason);
    }

    resetPermissionRequestsForTests();
    await vi.advanceTimersByTimeAsync(PERMISSION_REQUEST_WINDOW_MS + 1000);

    const hostAfter = makePersistentHost(store);
    configurePermissionRequests(hostAfter);
    expect(await restorePendingPermissionRequests()).toEqual({ restored: 0, expired: 1 });

    // M8: raising the exact same change before boot settle runs must create a brand-new live request, not dedupe onto the expired one.
    const second = await raisePermissionRequest({
      requesterId: "main",
      change: projectPoolChange,
      reason: "Ask again after restart",
      sessionKey: "agent:main:aa:local-one",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) {
      throw new Error(second.reason);
    }
    expect(second.deduplicated).toBe(false);
    expect(second.record.id).not.toBe(first.record.id);

    // M10: if the expired-on-restore record is already non-pending, boot settle skips it without delivering a turn.
    const restoredRecord = getPermissionRequest(first.record.id);
    expect(restoredRecord).toBeDefined();
    restoredRecord!.status = "denied";
    expect(await settleExpiredRestoredPermissionRequests()).toBe(0);
    expect(hostAfter.deliverTurn).not.toHaveBeenCalled();
  });

  it("expires a record when describeAgent or checkChange throws on restore without aborting boot or other records (G1 / P7)", async () => {
    const store = makeMemoryStore();
    configurePermissionRequests(makePersistentHost(store));

    const first = await raisePermissionRequest({
      requesterId: "main",
      change: { kind: "tools", allow: ["read"], deny: [] },
      reason: "Read files",
      sessionKey: "agent:main:chat-throw-agent",
    });
    const second = await raisePermissionRequest({
      requesterId: "main",
      change: { kind: "tools", allow: ["write"], deny: [] },
      reason: "Write files",
      sessionKey: "agent:main:chat-throw-check",
    });
    const third = await raisePermissionRequest({
      requesterId: "main",
      change: { kind: "mode", mode: "everything" },
      reason: "Still live",
      sessionKey: "agent:main:chat-live",
    });
    if (!first.ok || !second.ok || !third.ok) {
      throw new Error("expected all three raises to succeed");
    }

    // Mutate the first stored record to use a requester id whose describeAgent will throw on boot.
    const storedFirst = store.snapshot.find((r) => r.id === first.record.id)!;
    storedFirst.requesterId = "flaky-agent";
    storedFirst.targetId = "flaky-agent";

    resetPermissionRequestsForTests();
    const baseAfter = makePersistentHost(store);
    const realDescribe = baseAfter.describeAgent;
    const hostAfter = {
      ...baseAfter,
      describeAgent: vi.fn(async (id: string) => {
        if (id === "flaky-agent") {
          throw new Error("agents not ready");
        }
        return await realDescribe(id);
      }),
      checkChange: vi.fn<NonNullable<PermissionRequestHost["checkChange"]>>(async (_target, change) => {
        if (change.kind === "tools" && change.allow.includes("write")) {
          throw new Error("workspace store unavailable");
        }
        return null;
      }),
    };
    configurePermissionRequests(hostAfter);

    // Restore must resolve rather than throw, keep third live, and mark first + second as expired-on-restore.
    await expect(restorePendingPermissionRequests()).resolves.toEqual({ restored: 1, expired: 2 });
    expect(listPermissionRequests({ status: "pending" }).map((r) => r.id)).toEqual([third.record.id]);
    expect(hostAfter.log.warn).toHaveBeenCalledTimes(2);

    // Approving a throwing record refuses without calling host.apply and notifies its chat once.
    const refused = await resolvePermissionRequest({
      id: first.record.id,
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(refused.ok).toBe(false);
    expect(hostAfter.apply).not.toHaveBeenCalled();

    // Boot settle settles the remaining throwing record (second) and leaves third live.
    expect(await settleExpiredRestoredPermissionRequests()).toBe(1);
    expect(hostAfter.deliverTurn).toHaveBeenCalledTimes(2);
    expect(listPermissionRequests({ status: "pending" }).map((r) => r.id)).toEqual([third.record.id]);
    expect(store.snapshot.map((r) => r.id)).toEqual([third.record.id]);
  });
});
