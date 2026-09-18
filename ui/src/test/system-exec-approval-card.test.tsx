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

  it("offers one standing answer, names the program, and says what it did", async () => {
    // The operator's ssh session asked before every command because the card
    // had no standing answer to give: Run and Deny only, while the runtime has
    // always honoured allow-always by adding the program to the agent's allowed
    // list. One click here covers every later command of that program.
    render(
      <SystemNoticeCard
        system={{
          type: "exec-approval",
          severity: "warn",
          data: {
            source: "exec-approval",
            event: "requested",
            approvalId: "hidden-approval-id",
            command: "ssh lena@192.168.100.11 'diskutil info disk2'",
            security: "allowlist",
            resolvedPath: "/usr/bin/ssh",
            expiresAtMs: Date.now() + 60_000,
          },
        }}
        text="Internal approval instructions"
      />,
    );

    const always = screen.getByRole("button", { name: "Always allow" });
    expect(always).toHaveAttribute("title", expect.stringContaining("before ssh runs"));
    fireEvent.click(always);
    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith("exec.approval.resolve", {
        id: "hidden-approval-id",
        decision: "allow-always",
      });
    });
    expect(screen.getByText("Command approved")).toBeInTheDocument();
    expect(screen.getByText("ssh now runs for this agent without asking.")).toBeInTheDocument();
  });

  it("does not offer a standing answer where the policy has nothing durable to write", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "exec-approval",
          severity: "warn",
          data: {
            source: "exec-approval",
            event: "requested",
            approvalId: "hidden-approval-id",
            command: "echo ready",
            security: "full",
            expiresAtMs: Date.now() + 60_000,
          },
        }}
        text="Internal approval instructions"
      />,
    );
    expect(screen.getByRole("button", { name: "Run" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Always allow" })).not.toBeInTheDocument();
  });

  /**
   * The 0.3.254 tenant shakedown found that answering Always on
   * `python3 -c 'print(1)'` wrote `/usr/bin/python3` to the allowlist, and the
   * allowlist matches on the program alone: every later `python3 -c
   * '<anything>'` then ran with no card. The runtime no longer writes that
   * entry and says so on the request, and the card must not offer what the
   * runtime will not keep.
   */
  it("does not offer a standing answer for a program that runs whatever it is given", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "exec-approval",
          severity: "warn",
          data: {
            source: "exec-approval",
            event: "requested",
            approvalId: "hidden-approval-id",
            command: "python3 -c 'print(1)'",
            security: "allowlist",
            resolvedPath: "/usr/bin/python3",
            alwaysAllowPersists: false,
            expiresAtMs: Date.now() + 60_000,
          },
        }}
        text="Internal approval instructions"
      />,
    );
    expect(screen.getByRole("button", { name: "Run" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Deny" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Always allow" })).not.toBeInTheDocument();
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

/**
 * The card has to be readable on a phone (operator, 2026-09-08: the approval
 * card is "impossible to read").
 *
 * A long command grew this block without limit, which put Run and Deny below
 * the fold of a 390px screen, and the operator inbox's copy of the same block
 * capped it at four rems with `overflow-hidden`, which cut the command off with
 * nothing to scroll. The block is its own scroll container now: capped,
 * scrollable in both axes, and the buttons stay where they were.
 */
describe("SystemNoticeCard exec approval on a narrow screen", () => {
  const LONG_COMMAND = [
    "ssh deploy@example.internal 'set -euo pipefail;",
    "  cd /srv/app/releases/2026-09-08T09-00-00Z &&",
    "  ./bin/migrate --yes --batch-size 500 --report /var/log/app/migrate.log &&",
    "  ./bin/reindex --shards 8 --since 2026-09-01 --exclude archived,drafts &&",
    "  systemctl --user restart app.service app-worker.service app-scheduler.service &&",
    "  curl -sS --fail --retry 3 https://example.internal/healthz'",
  ].join("\n");

  function longCommandCard() {
    return (
      <SystemNoticeCard
        system={{
          type: "exec-approval",
          severity: "warn",
          data: {
            source: "exec-approval",
            event: "requested",
            approvalId: "hidden-approval-id",
            command: LONG_COMMAND,
            expiresAtMs: Date.now() + 60_000,
          },
        }}
        text="Internal approval instructions"
      />
    );
  }

  it("gives the command its own scroll box instead of clipping or growing", () => {
    render(longCommandCard());

    const block = document.querySelector("[data-exec-approval-command]");
    expect(block).not.toBeNull();
    // Scrollable, capped, and not clipped: `overflow-hidden` here is the
    // defect, not a variant of the fix.
    expect(block).toHaveClass("overflow-auto");
    expect(block).toHaveClass("overscroll-contain");
    expect(block).toHaveClass("max-h-[min(16rem,45dvh)]");
    expect(block?.className).not.toContain("overflow-hidden");
    // Both axes pan under a finger, and pinch-zoom still works.
    expect(block).toHaveClass("touch-pan-x", "touch-pan-y", "touch-pinch-zoom");
    // A long command wraps rather than running off the side, and the line
    // breaks the operator typed are kept.
    expect(block).toHaveClass("whitespace-pre-wrap", "break-words");
    expect(block?.textContent).toContain("--batch-size 500");
    expect(block?.textContent).toContain("https://example.internal/healthz");
  });

  it("keeps the buttons reachable however long the command is", () => {
    render(longCommandCard());

    // The block scrolls inside itself, so the decision never moves off screen.
    expect(screen.getByRole("button", { name: "Run" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
  });
});
