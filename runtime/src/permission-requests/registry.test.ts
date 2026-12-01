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
  type PermissionRequestAgent,
  type PermissionRequestHost,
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
    expect(host.apply).toHaveBeenCalledWith(expect.objectContaining({ id: record.id, targetId: "helper" }));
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
