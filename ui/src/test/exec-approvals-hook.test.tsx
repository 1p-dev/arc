import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APPROVAL_QUIET_MS, expiredApprovalMessage, useExecApprovals } from "@/gateway/execApprovals";
import { GatewayContext } from "@/gateway/store";

type GatewayReply = { ok: boolean; payload?: unknown; error?: unknown };

function harness(listed: unknown[] = []) {
  const eventHandlers = new Map<string, (payload: unknown) => void>();
  const request = vi.fn<(method: string) => Promise<GatewayReply>>(async (method: string) =>
    method === "exec.approval.list" ? { ok: true, payload: { approvals: listed } } : { ok: true },
  );
  const gateway = {
    status: "connected",
    request,
    on: (event: string, handler: (payload: unknown) => void) => {
      eventHandlers.set(event, handler);
      return () => eventHandlers.delete(event);
    },
    onStatus: () => () => {},
  };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>
  );
  return { eventHandlers, request, wrapper };
}

function approval(id: string, expiresInMs: number) {
  return {
    id,
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + expiresInMs,
    request: { command: `echo ${id}`, agentId: "main" },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("useExecApprovals", () => {
  it("hydrates pending approvals, consumes live events and resolves through the runtime", async () => {
    const { eventHandlers, request, wrapper } = harness([approval("approval-1", 60_000)]);

    const { result } = renderHook(() => useExecApprovals(), { wrapper });
    await waitFor(() => expect(result.current.approvals).toHaveLength(1));

    act(() => {
      eventHandlers.get("exec.approval.requested")?.(approval("approval-2", 60_000));
    });
    expect(result.current.approvals.map((entry) => entry.id)).toEqual(["approval-1", "approval-2"]);

    await act(async () => {
      await result.current.resolve("approval-2", "deny");
    });
    expect(request).toHaveBeenCalledWith("exec.approval.resolve", {
      id: "approval-2",
      decision: "deny",
    });
    expect(result.current.approvals.map((entry) => entry.id)).toEqual(["approval-1"]);
  });

  /**
   * The list said "no pending approvals" while three expired prompts sat in the
   * chat (2026-09-07). An entry that times out moves to `expired` and stays
   * there for an hour, so the two surfaces tell the operator the same story.
   */
  it("moves a timed-out approval to the expired list and keeps it for an hour", async () => {
    vi.useFakeTimers();
    const { eventHandlers, wrapper } = harness();
    const { result } = renderHook(() => useExecApprovals(), { wrapper });
    await act(async () => {});

    act(() => {
      eventHandlers.get("exec.approval.requested")?.(approval("approval-late", 120_000));
    });
    expect(result.current.approvals).toHaveLength(1);
    expect(result.current.expired).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(121_000);
    });
    expect(result.current.approvals).toHaveLength(0);
    expect(result.current.expired.map((entry) => entry.id)).toEqual(["approval-late"]);

    // Still there most of an hour later, gone once the hour is up.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50 * 60 * 1000);
    });
    expect(result.current.expired).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
    });
    expect(result.current.expired).toHaveLength(0);
  });

  it("lets a refresh add to the list without dropping what it does not mention", async () => {
    vi.useFakeTimers();
    const { eventHandlers, wrapper, request } = harness();
    const { result } = renderHook(() => useExecApprovals(), { wrapper });
    await act(async () => {});

    act(() => {
      eventHandlers.get("exec.approval.requested")?.(approval("approval-late", 120_000));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(121_000);
    });
    expect(result.current.expired).toHaveLength(1);

    request.mockImplementation(async (method: string) =>
      method === "exec.approval.list" ? { ok: true, payload: { approvals: [] } } : { ok: true },
    );
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.expired.map((entry) => entry.id)).toEqual(["approval-late"]);
  });

  it("drops an entry the runtime resolved rather than showing it as expired", async () => {
    vi.useFakeTimers();
    const { eventHandlers, wrapper } = harness();
    const { result } = renderHook(() => useExecApprovals(), { wrapper });
    await act(async () => {});

    act(() => {
      eventHandlers.get("exec.approval.requested")?.(approval("approval-answered", 120_000));
    });
    act(() => {
      eventHandlers.get("exec.approval.resolved")?.({ id: "approval-answered" });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(121_000);
    });

    expect(result.current.approvals).toHaveLength(0);
    expect(result.current.expired).toHaveLength(0);
  });

  /**
   * Finding 3 of the 0.3.206 integration probe. `exec.approval.list` mapped the
   * pending records alone, so two minutes after a card expired the snapshot was
   * `{"approvals":[]}` and the hour-long visible window existed only inside the
   * browser that happened to watch the timeout. A reload, a second browser, or
   * an operator arriving after the fact saw nothing.
   */
  it("takes the expired entries the snapshot now carries, so a reload shows them", async () => {
    const expiredAtMs = Date.now() - 5 * 60 * 1000;
    const { wrapper } = harness([
      {
        id: "approval-missed",
        createdAtMs: expiredAtMs - 120_000,
        expiresAtMs: expiredAtMs,
        request: { command: "echo missed", agentId: "main" },
        expired: true,
        expiredAtMs,
      },
    ]);

    const { result } = renderHook(() => useExecApprovals(), { wrapper });

    await waitFor(() => expect(result.current.expired).toHaveLength(1));
    expect(result.current.expired[0]?.id).toBe("approval-missed");
    expect(result.current.expired[0]?.expiredAtMs).toBe(expiredAtMs);
    // And it is not something anybody can still answer.
    expect(result.current.approvals).toHaveLength(0);
  });

  it("believes the gateway's mark over its own clock", async () => {
    // A browser a few seconds behind would otherwise count a dropped approval
    // as one still waiting for an answer.
    const { wrapper } = harness([
      {
        id: "approval-skewed",
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
        request: { command: "echo skewed", agentId: "main" },
        expired: true,
        expiredAtMs: Date.now(),
      },
    ]);

    const { result } = renderHook(() => useExecApprovals(), { wrapper });

    await waitFor(() => expect(result.current.expired).toHaveLength(1));
    expect(result.current.approvals).toHaveLength(0);
  });

  it("hands back the runtime's expiry instant when a late click is refused", async () => {
    const expiredAtMs = Date.now() - 29 * 60 * 1000;
    const { eventHandlers, wrapper, request } = harness();
    request.mockImplementation(async (method: string) =>
      method === "exec.approval.resolve"
        ? {
            ok: false,
            payload: {
              error: "approval_expired",
              message: "This approval expired and the command was not run.",
              expiredAtMs,
            },
          }
        : { ok: true, payload: { approvals: [] } },
    );
    const { result } = renderHook(() => useExecApprovals(), { wrapper });
    act(() => {
      eventHandlers.get("exec.approval.requested")?.(approval("approval-late", 60_000));
    });

    let outcome: { ok: boolean; expiredAtMs?: number } = { ok: true };
    await act(async () => {
      outcome = await result.current.resolve("approval-late", "allow-once");
    });

    expect(outcome).toEqual({ ok: false, expiredAtMs });
    // A refused resolve leaves the entry on the list; only a real decision removes it.
    expect(result.current.approvals).toHaveLength(1);
  });

  it("reads a plain failure as a failure, not as an expiry", async () => {
    const { wrapper, request } = harness();
    request.mockImplementation(async (method: string) =>
      method === "exec.approval.resolve"
        ? { ok: false, error: { code: "INVALID_REQUEST", message: "unknown or expired approval id" } }
        : { ok: true, payload: { approvals: [] } },
    );
    const { result } = renderHook(() => useExecApprovals(), { wrapper });

    let outcome: { ok: boolean; expiredAtMs?: number } = { ok: true };
    await act(async () => {
      outcome = await result.current.resolve("never-existed", "allow-once");
    });

    expect(outcome).toEqual({ ok: false, expiredAtMs: undefined });
  });
});

/**
 * Quiet (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 8): a card
 * waits in its chat, and the bell takes it up only once it has gone
 * unanswered for two minutes. The window is 30 minutes under a mode.
 */
describe("useExecApprovals: the quiet two minutes and the 30-minute window", () => {
  const WINDOW_MS = 30 * 60 * 1000;

  it("holds a new card back from the bell for two minutes", async () => {
    vi.useFakeTimers();
    const { eventHandlers, wrapper } = harness();
    const { result } = renderHook(() => useExecApprovals(), { wrapper });
    await act(async () => {});

    act(() => {
      eventHandlers.get("exec.approval.requested")?.(approval("approval-new", WINDOW_MS));
    });
    expect(result.current.approvals).toHaveLength(1);
    expect(result.current.overdue).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(APPROVAL_QUIET_MS - 1_000);
    });
    expect(result.current.overdue).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(result.current.overdue.map((entry) => entry.id)).toEqual(["approval-new"]);
  });

  it("takes up a take-on card at once, since it holds its turn, while an ordinary card still waits", async () => {
    vi.useFakeTimers();
    const { eventHandlers, wrapper } = harness();
    const { result } = renderHook(() => useExecApprovals(), { wrapper });
    await act(async () => {});

    const takeOn = approval("approval-take-on", 5 * 60 * 1000);
    act(() => {
      eventHandlers.get("exec.approval.requested")?.({
        ...takeOn,
        request: { ...takeOn.request, openCommand: true },
      });
      eventHandlers.get("exec.approval.requested")?.(approval("approval-command", WINDOW_MS));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(result.current.approvals).toHaveLength(2);
    expect(result.current.overdue.map((entry) => entry.id)).toEqual(["approval-take-on"]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(APPROVAL_QUIET_MS);
    });
    expect([...result.current.overdue.map((entry) => entry.id)].sort()).toEqual([
      "approval-command",
      "approval-take-on",
    ]);
  });

  it("keeps the facts of a question to turn something back on, and only on a take-on card", async () => {
    const { eventHandlers, wrapper } = harness();
    const { result } = renderHook(() => useExecApprovals(), { wrapper });
    await act(async () => {});
    const turnOn = { target: "provider" };
    act(() => {
      for (const openCommand of [true, false]) {
        const one = approval(`approval-${openCommand}`, WINDOW_MS);
        eventHandlers.get("exec.approval.requested")?.({ ...one, request: { ...one.request, openCommand, turnOn } });
      }
    });
    const kept = Object.fromEntries(result.current.approvals.map((entry) => [entry.id, entry.request.turnOn]));
    expect(kept).toEqual({ "approval-true": turnOn, "approval-false": undefined });
  });

  it("takes up at once a card that has already waited, as a reload finds it", async () => {
    const { wrapper } = harness([
      {
        id: "approval-waiting",
        createdAtMs: Date.now() - 5 * 60 * 1000,
        expiresAtMs: Date.now() + 25 * 60 * 1000,
        request: { command: "echo waiting", agentId: "main" },
      },
    ]);

    const { result } = renderHook(() => useExecApprovals(), { wrapper });

    await waitFor(() => expect(result.current.overdue).toHaveLength(1));
  });

  it("keeps a card answerable for its 30 minutes, then moves it to expired", async () => {
    vi.useFakeTimers();
    const { eventHandlers, wrapper } = harness();
    const { result } = renderHook(() => useExecApprovals(), { wrapper });
    await act(async () => {});

    act(() => {
      eventHandlers.get("exec.approval.requested")?.(approval("approval-slow", WINDOW_MS));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WINDOW_MS - 1_000);
    });
    expect(result.current.overdue).toHaveLength(1);
    expect(result.current.expired).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(result.current.approvals).toHaveLength(0);
    expect(result.current.overdue).toHaveLength(0);
    expect(result.current.expired.map((entry) => entry.id)).toEqual(["approval-slow"]);
  });

  it("waits on one timer, not a tick a second", async () => {
    vi.useFakeTimers();
    const { eventHandlers, wrapper } = harness();
    renderHook(() => useExecApprovals(), { wrapper });
    await act(async () => {});
    expect(vi.getTimerCount()).toBe(0);

    act(() => {
      eventHandlers.get("exec.approval.requested")?.(approval("approval-timer", WINDOW_MS));
    });
    expect(vi.getTimerCount()).toBe(1);
  });

  it("reads the card facts the gate sends", async () => {
    const { wrapper } = harness([
      {
        ...approval("approval-rm", WINDOW_MS),
        request: {
          command: "rm -rf build/",
          agentId: "main",
          programs: ["rm", 3],
          recursiveForceDelete: true,
          deleteTargets: ["build/"],
        },
      },
    ]);

    const { result } = renderHook(() => useExecApprovals(), { wrapper });

    await waitFor(() => expect(result.current.approvals).toHaveLength(1));
    expect(result.current.approvals[0]?.request).toEqual(
      expect.objectContaining({ programs: ["rm"], recursiveForceDelete: true, deleteTargets: ["build/"] }),
    );
  });
});

describe("expiredApprovalMessage", () => {
  it("names the time, the consequence and the way out", () => {
    const at = new Date(2026, 8, 7, 15, 40, 23).getTime();
    const time = new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

    expect(expiredApprovalMessage(at)).toBe(
      `Expired at ${time}, the command was not run; ask the agent to run it again.`,
    );
  });
});
