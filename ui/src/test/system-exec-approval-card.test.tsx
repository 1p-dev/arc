import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  request: vi.fn(async () => ({ ok: true }) as { ok: boolean; payload?: unknown }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { expiredApprovalMessage } from "@/gateway/execApprovals";

function requestedCard(expiresAtMs: number | undefined) {
  return (
    <SystemNoticeCard
      system={{
        type: "exec-approval",
        severity: "warn",
        data: {
          source: "exec-approval",
          event: "requested",
          approvalId: "hidden-approval-id",
          command: "echo ready",
          ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        },
      }}
      text="Internal approval instructions"
    />
  );
}

afterEach(() => {
  vi.useRealTimers();
  mocks.request.mockReset();
  mocks.request.mockResolvedValue({ ok: true });
});

describe("SystemNoticeCard exec approval", () => {
  it("shows a one-click approval without exposing orchestration identifiers", async () => {
    render(requestedCard(Date.now() + 60_000));

    expect(screen.getByText("Command needs approval")).toBeInTheDocument();
    expect(screen.getByText("echo ready")).toBeInTheDocument();
    expect(screen.queryByText("hidden-approval-id")).not.toBeInTheDocument();
    expect(screen.queryByText("Internal approval instructions")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith("exec.approval.resolve", {
        id: "hidden-approval-id",
        decision: "allow-once",
      });
    });
    expect(screen.getByText("Command approved")).toBeInTheDocument();
  });

  it("renders a completed command as a compact status", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "exec-approval",
          severity: "info",
          data: {
            source: "exec-approval",
            event: "completed",
            approvalId: "hidden-approval-id",
            command: "echo ready",
            exitCode: 0,
          },
        }}
        text="Model-only completion detail"
      />,
    );

    expect(screen.getByText("Command finished")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Run" })).not.toBeInTheDocument();
    expect(screen.queryByText("Model-only completion detail")).not.toBeInTheDocument();
  });

  it("counts the wait down while the card can still be answered", async () => {
    vi.useFakeTimers();
    const expiresAtMs = Date.now() + 120_000;
    render(requestedCard(expiresAtMs));

    expect(screen.getByText("Expires in 2:00")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(75_000);
    });
    expect(screen.getByText("Expires in 0:45")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run" })).toBeEnabled();
  });

  /**
   * The card the operator came back to. Before this, it still read "Command
   * needs approval" with live buttons, and clicking one produced "Failed to
   * submit approval" (2026-09-07, items 27 to 30).
   */
  it("flips to the expired sentence with the buttons disabled", async () => {
    vi.useFakeTimers();
    const expiresAtMs = Date.now() + 120_000;
    render(requestedCard(expiresAtMs));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(121_000);
    });

    expect(screen.getByText("Approval expired")).toBeInTheDocument();
    expect(screen.getByText(expiredApprovalMessage(expiresAtMs))).toBeInTheDocument();
    expect(screen.queryByText("Expires in 0:00")).not.toBeInTheDocument();
    // Disabled, not removed: the operator has to see that there WAS a prompt.
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("renders the runtime's approval_expired refusal as the same sentence", async () => {
    const expiredAtMs = Date.now() - 29 * 60 * 1000;
    mocks.request.mockResolvedValue({
      ok: false,
      payload: {
        error: "approval_expired",
        message: "This approval expired and the command was not run.",
        expiredAtMs,
      },
    });
    // No expiry on the entry, so only the runtime's answer can say when: this
    // is the card whose timer never fired because the tab was asleep.
    render(requestedCard(undefined));

    fireEvent.click(screen.getByRole("button", { name: "Run" }));

    await waitFor(() => {
      expect(screen.getByText("Approval expired")).toBeInTheDocument();
    });
    expect(screen.getByText(expiredApprovalMessage(expiredAtMs))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled();
    expect(
      screen.queryByText("This approval expired or could not be saved."),
    ).not.toBeInTheDocument();
  });

  /**
   * Finding 2 of the 0.3.206 integration probe on mai. The runtime's follow-up
   * entry rolls up over the request (`rollupKey: exec-approval:<id>`), so this
   * is the card an operator returns to. It arrived carrying `event: "denied"`
   * and rendered "Command not run" with no time and no buttons, which is what a
   * deny they had made themselves looks like.
   */
  it("renders the runtime's expired follow-up as an expiry, not a deny", () => {
    const expiredAtMs = Date.now() - 4 * 60 * 1000;
    render(
      <SystemNoticeCard
        system={{
          type: "exec-approval",
          severity: "warn",
          data: {
            source: "exec-approval",
            event: "expired",
            approvalId: "hidden-approval-id",
            command: "echo probe-int1-a4b-watch [#2591ccf1]",
            reason: "approval-timeout",
            expiredAtMs,
          },
        }}
        text="Model-only expiry detail"
      />,
    );

    expect(screen.getByText("Approval expired")).toBeInTheDocument();
    expect(screen.queryByText("Command not run")).not.toBeInTheDocument();
    // The reload case: the request entry is gone, so the follow-up's own
    // timestamp is the only one the card has.
    expect(screen.getByText(expiredApprovalMessage(expiredAtMs))).toBeInTheDocument();
    // Disabled, not removed. "Where did the prompt go?" is the wrong question
    // to leave an operator with.
    expect(screen.getByRole("button", { name: "Run" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("still renders an operator's deny as a deny", () => {
    // The control: an expiry and a decision must not read alike in either
    // direction.
    render(
      <SystemNoticeCard
        system={{
          type: "exec-approval",
          severity: "warn",
          data: {
            source: "exec-approval",
            event: "denied",
            approvalId: "hidden-approval-id",
            command: "echo ready",
            reason: "user-denied",
          },
        }}
        text="Model-only deny detail"
      />,
    );

    expect(screen.getByText("Command not run")).toBeInTheDocument();
    expect(screen.queryByText("Approval expired")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Run" })).not.toBeInTheDocument();
  });

  it("keeps the generic failure line for a refusal that is not an expiry", async () => {
    mocks.request.mockResolvedValue({
      ok: false,
      payload: undefined,
    });
    render(requestedCard(Date.now() + 60_000));

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));

    await waitFor(() => {
      expect(screen.getByText("This approval expired or could not be saved.")).toBeInTheDocument();
    });
  });
});
