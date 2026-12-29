/** @vitest-environment jsdom */

/**
 * An approval that ends weeks from now waits quietly. A browser's timer holds about 24.8 days and fires at once when
 * given more; the fake timers here do the same.
 */

import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecApprovalCard } from "@/components/chat/ExecApprovalCard";
import { APPROVAL_QUIET_MS, useExecApprovals } from "@/gateway/execApprovals";
import { GatewayContext } from "@/gateway/store";

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => [{ id: "main", name: "Nova", isDefault: true, sessions: { count: 0 } }],
}));

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-06-10T12:00:00Z").getTime();
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

function gatewayWith(approvals: unknown[]) {
  const gateway = {
    status: "connected",
    request: vi.fn(async () => ({ ok: true, payload: { approvals } })),
    on: () => () => {},
    onStatus: () => () => {},
  };
  return ({ children }: { children: ReactNode }) => (
    <GatewayContext.Provider value={gateway as never}>
      <MemoryRouter>{children}</MemoryRouter>
    </GatewayContext.Provider>
  );
}

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("an approval that ends in 31 days", () => {
  it("draws the list of approvals no more often while it waits, and expires it when its time comes", async () => {
    const approval = {
      id: "approval-1",
      createdAtMs: NOW,
      expiresAtMs: NOW + 31 * DAY_MS,
      request: { command: "echo sample", agentId: "main" },
    };
    let draws = 0;
    const { result } = renderHook(() => { draws += 1; return useExecApprovals(); }, { wrapper: gatewayWith([approval]) });
    await pass(APPROVAL_QUIET_MS + 1_000);
    expect(result.current.overdue).toHaveLength(1);

    const before = draws;
    for (let second = 0; second < 5; second += 1) await pass(1_000);
    expect(draws).toBe(before);
    expect(result.current.approvals).toHaveLength(1);

    await pass(25 * DAY_MS);
    expect(result.current.approvals).toHaveLength(1);
    await pass(6 * DAY_MS);
    expect(result.current.approvals).toHaveLength(0);
  });

  it("keeps its card open, and says it has expired only when its time comes", async () => {
    render(
      <ExecApprovalCard
        data={{
          event: "requested",
          approvalId: "approval-1",
          agentId: "main",
          command: "python3 report.py",
          programs: ["python3"],
          expiresAtMs: NOW + 31 * DAY_MS,
        }}
      />,
      { wrapper: gatewayWith([]) },
    );
    for (let second = 0; second < 3; second += 1) await pass(1_000);
    expect(screen.getByRole("group")).toHaveAttribute("data-exec-approval-state", "requested");
    expect(screen.queryByText("Expires soon")).toBeNull();

    await pass(25 * DAY_MS);
    expect(screen.getByRole("group")).toHaveAttribute("data-exec-approval-state", "requested");
    expect(screen.queryByText("Expires soon")).toBeNull();
    // The "Expires soon" warning and expiry are consecutive useNowAt timers, so let the first
    // flush and schedule the second before advancing past expiry.
    await pass(6 * DAY_MS - 30_000);
    expect(screen.getByRole("group")).toHaveAttribute("data-exec-approval-state", "requested");
    expect(screen.getByText("Expires soon")).toBeInTheDocument();
    await pass(30_000);
    expect(document.querySelector("[data-exec-approval-state='expired']")).not.toBeNull();
  });
});
