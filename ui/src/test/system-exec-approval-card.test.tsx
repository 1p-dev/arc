import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

// The approval card, redesigned small (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md,
// sections 4, 5 and 8): the program's icon and the question "Can Nova use
// Python?", Once, Always and No, and a link to the agent's Permissions tab. No
// countdown; "Expires soon" in the last minute of the 30-minute window; one
// line once answered.

const mocks = vi.hoisted(() => ({
  request: vi.fn(async () => ({ ok: true }) as { ok: boolean; payload?: unknown }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
}));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => [
    { id: "nova", name: "Nova", isDefault: false, sessions: { count: 0 } },
    { id: "mai", name: "Mai", isDefault: true, sessions: { count: 0 } },
  ],
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { expiredApprovalMessage } from "@/gateway/execApprovals";
// The window the runtime gives a card under a permission mode
// (PERMISSION_APPROVAL_WINDOW_MS in runtime/src/canon/exec-permission-modes.ts).
// The card never assumes it: it reads `expiresAtMs` off the entry.
const WINDOW_MS = 30 * 60 * 1000;

function card(data: Record<string, unknown>) {
  return (
    <MemoryRouter>
      <SystemNoticeCard
        system={{
          type: "exec-approval",
          severity: "warn",
          data: { source: "exec-approval", approvalId: "hidden-approval-id", agentId: "nova", ...data },
        }}
        text="Internal approval instructions"
      />
    </MemoryRouter>
  );
}

function pythonCard(extra: Record<string, unknown> = {}) {
  return card({
    event: "requested",
    command: "python3 scripts/report.py --month 9",
    security: "allowlist",
    resolvedPath: "/usr/bin/python3",
    programs: ["python3"],
    permissionMode: "most-things",
    expiresAtMs: Date.now() + WINDOW_MS,
    ...extra,
  });
}

const ALWAYS_RM_NOTE =
  "Always lets Nova run rm in any form from now on without asking you. A recursive forced delete still needs Nova's own confirmation, and the protected places can never be deleted.";

function rmCard(extra: Record<string, unknown> = {}) {
  return card({
    event: "requested",
    command: "rm -rf build/",
    security: "allowlist",
    resolvedPath: "/usr/bin/rm",
    programs: ["rm"],
    recursiveForceDelete: true,
    deleteTargets: ["build/"],
    alwaysAllowPersists: true,
    permissionMode: "most-things",
    expiresAtMs: Date.now() + WINDOW_MS,
    ...extra,
  });
}

afterEach(() => {
  vi.useRealTimers();
  mocks.request.mockReset();
  mocks.request.mockResolvedValue({ ok: true });
});

describe("the approval card", () => {
  it("asks a small question with the program's icon, three answers and the way to change it", () => {
    render(pythonCard());

    expect(screen.getByRole("group", { name: "Can Nova use Python?" })).toBeInTheDocument();
    expect(screen.getByText("Can Nova use Python?")).toBeInTheDocument();
    expect(document.querySelector('[data-program-icon="FileCode2"]')).not.toBeNull();
    expect(screen.getByRole("button", { name: "Once" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Always" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "No" })).toBeEnabled();
    // The command is one line until tapped.
    expect(screen.getByText("python3 scripts/report.py --month 9")).toHaveClass("truncate");

    const link = screen.getByRole("link", { name: /Change what Nova can run/ });
    expect(link).toHaveAttribute("href", "/agents/nova/settings/permissions");
    // Drawn with the agent's mode icon, in the mode's colour.
    expect(link.querySelector('[data-permission-mode-icon="most-things"]')).not.toBeNull();

    // Nothing internal leaks onto the card.
    expect(screen.queryByText("hidden-approval-id")).not.toBeInTheDocument();
    expect(screen.queryByText("Internal approval instructions")).not.toBeInTheDocument();
    // And nothing counts down.
    expect(screen.queryByText(/Expires/)).not.toBeInTheDocument();
  });

  it("names every program a chain needs in one question", () => {
    render(pythonCard({ programs: ["python3", "rsync"] }));

    expect(screen.getByText("Can Nova use Python and rsync?")).toBeInTheDocument();
  });

  // Operator ruling 2026-10-20: the card a confirmed rm -rf raises (where the
  // mode asks the operator) offers Always like any other command. The
  // coordinator's decision and the security review of the same day: that
  // Always saves rm in any form, not this delete, so the button says so and the
  // note says the agent still confirms and the hard stops still apply.
  it("asks about a recursive forced delete as a delete, and words Always as what it saves", () => {
    render(rmCard());

    expect(screen.getByText("Can Nova delete build/?")).toBeInTheDocument();
    expect(document.querySelector('[data-program-icon="Trash2"]')).not.toBeNull();
    expect(document.querySelector("[data-exec-approval-delete-warning]")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Once" })).toBeInTheDocument();
    const always = screen.getByRole("button", { name: "Always allow rm" });
    expect(always).toHaveAttribute("title", ALWAYS_RM_NOTE);
    expect(screen.getByText(ALWAYS_RM_NOTE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "No" })).toBeInTheDocument();
  });

  it("keeps the plain Always, with no delete note, on any other card", () => {
    render(pythonCard());

    expect(screen.getByRole("button", { name: "Always" })).toBeInTheDocument();
    expect(document.querySelector("[data-exec-approval-always-note]")).toBeNull();
  });

  it("offers no Always for a forced delete the runtime says it would not keep", () => {
    render(rmCard({ alwaysAllowPersists: false }));

    expect(screen.queryByRole("button", { name: /Always/ })).not.toBeInTheDocument();
    expect(document.querySelector("[data-exec-approval-always-note]")).toBeNull();
  });

  it("offers no Always where the runtime says it would not keep it", () => {
    render(pythonCard({ alwaysAllowPersists: false }));

    expect(screen.getByRole("button", { name: "Once" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Always" })).not.toBeInTheDocument();
  });

  it("Once runs it this time, and the card becomes one line", async () => {
    render(pythonCard());

    fireEvent.click(screen.getByRole("button", { name: "Once" }));
    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith("exec.approval.resolve", {
        id: "hidden-approval-id",
        decision: "allow-once",
      });
    });
    await screen.findByText("Once:");
    expect(screen.getByRole("status")).toHaveTextContent("Once: python3");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("Always keeps the program for good, and says so in one line", async () => {
    render(pythonCard());

    fireEvent.click(screen.getByRole("button", { name: "Always" }));
    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith("exec.approval.resolve", {
        id: "hidden-approval-id",
        decision: "allow-always",
      });
    });
    await screen.findByText("Always:");
    expect(screen.getByRole("status")).toHaveTextContent("Always: python3");
  });

  it("No means not this time", async () => {
    render(pythonCard());

    const no = screen.getByRole("button", { name: "No" });
    expect(no).toHaveAttribute("title", "Not this time");
    fireEvent.click(no);
    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith("exec.approval.resolve", {
        id: "hidden-approval-id",
        decision: "deny",
      });
    });
    await screen.findByText("No:");
    expect(screen.getByRole("status")).toHaveTextContent("No: python3");
  });

  it("shows the whole command when tapped, in a box that scrolls rather than clips", () => {
    const long = [
      "ssh deploy@example.internal 'set -euo pipefail;",
      "  ./bin/migrate --yes --batch-size 500 --report /var/log/app/migrate.log &&",
      "  curl -sS --fail --retry 3 https://example.internal/healthz'",
    ].join("\n");
    render(pythonCard({ command: long, programs: ["ssh"] }));

    fireEvent.click(screen.getByRole("button", { name: "Show the whole command" }));

    const block = document.querySelector("[data-exec-approval-command]");
    expect(block).toHaveClass("overflow-auto", "overscroll-contain", "max-h-[min(16rem,45dvh)]");
    expect(block).toHaveClass("touch-pan-x", "touch-pan-y", "touch-pinch-zoom", "whitespace-pre-wrap", "break-words");
    expect(block?.className).not.toContain("overflow-hidden");
    expect(block?.textContent).toContain("https://example.internal/healthz");
    // The answers stay where they were.
    expect(screen.getByRole("button", { name: "Once" })).toBeEnabled();
  });

  it("stays quiet for 29 minutes, says Expires soon in the last one, and expires at 30", async () => {
    vi.useFakeTimers();
    const expiresAtMs = Date.now() + WINDOW_MS;
    render(pythonCard({ expiresAtMs }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(WINDOW_MS - 61_000);
    });
    expect(screen.queryByText("Expires soon")).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText("Expires soon")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Once" })).toBeEnabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.getByText(expiredApprovalMessage(expiresAtMs))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Once" })).not.toBeInTheDocument();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("arms one timer for the window, not a tick a second", () => {
    vi.useFakeTimers();
    render(pythonCard());

    expect(vi.getTimerCount()).toBe(1);
  });

  it("renders the runtime's approval_expired refusal as the expiry sentence", async () => {
    const expiredAtMs = Date.now() - 29 * 60 * 1000;
    mocks.request.mockResolvedValue({
      ok: false,
      payload: { error: "approval_expired", message: "expired", expiredAtMs },
    });
    render(pythonCard({ expiresAtMs: undefined }));

    fireEvent.click(screen.getByRole("button", { name: "Once" }));

    await screen.findByText(expiredApprovalMessage(expiredAtMs));
    expect(screen.queryByText("This answer could not be saved. Try again.")).not.toBeInTheDocument();
  });

  it("keeps the answers and says so when an answer could not be saved", async () => {
    mocks.request.mockResolvedValue({ ok: false, payload: undefined });
    render(pythonCard());

    fireEvent.click(screen.getByRole("button", { name: "No" }));

    await screen.findByText("This answer could not be saved. Try again.");
    expect(screen.getByRole("button", { name: "No" })).toBeEnabled();
  });

  it("offers Always and No on a card parked by a run that has ended", () => {
    render(pythonCard({ parked: true }));

    expect(screen.queryByRole("button", { name: "Once" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Always" })).toBeInTheDocument();
    expect(screen.getByText("The run that asked has ended. Always lets the next run use Python.")).toBeInTheDocument();
  });
});

/**
 * A take-on card (`openCommand`): the runtime raises it with its own words in
 * the command, so the operator must see them before Once can be pressed. The
 * command is open from the start, and Once waits for a moment of it being
 * open and, when the box scrolls, for its end to have been reached. No can be
 * pressed at once.
 */
describe("the take-on card", () => {
  const TAKE_ON_TEXT = [
    "Take on Ada's message in the team chat:",
    "  reply that the report is ready,",
    "  and attach last month's figures.",
  ].join("\n");

  function takeOnCard(extra: Record<string, unknown> = {}) {
    return card({
      event: "requested",
      command: TAKE_ON_TEXT,
      host: "gateway",
      alwaysAllowPersists: false,
      openCommand: true,
      expiresAtMs: Date.now() + WINDOW_MS,
      ...extra,
    });
  }

  const layoutSpies: Array<{ mockRestore: () => void }> = [];
  // A box 100px tall over 600px of command.
  function fakeOverflowingBox() {
    layoutSpies.push(
      vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(600),
      vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(100),
    );
  }

  afterEach(() => {
    for (const spy of layoutSpies.splice(0)) spy.mockRestore();
  });

  it("shows the whole command open, with its line breaks, without a tap", () => {
    vi.useFakeTimers();
    render(takeOnCard());

    expect(screen.queryByRole("button", { name: "Show the whole command" })).not.toBeInTheDocument();
    const block = document.querySelector("[data-exec-approval-command]");
    expect(block).toHaveAttribute("data-exec-approval-open-command");
    expect(block).toHaveClass("whitespace-pre-wrap", "break-words", "overflow-auto");
    expect(block).not.toHaveClass("truncate");
    expect(block?.textContent).toBe(TAKE_ON_TEXT);
    expect(screen.queryByRole("button", { name: /Always/ })).not.toBeInTheDocument();
  });

  it("keeps Once off for a moment after it opens, and No on from the start", async () => {
    vi.useFakeTimers();
    render(takeOnCard());

    expect(screen.getByRole("button", { name: "Once" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Once" })).toHaveAttribute("title", "Read the whole command first");
    expect(screen.getByRole("button", { name: "No" })).toBeEnabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_499);
    });
    expect(screen.getByRole("button", { name: "Once" })).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByRole("button", { name: "Once" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Once" })).toHaveAttribute("title", "Run it this time only");
    expect(document.querySelector("[data-exec-approval-read-to-end]")).toBeNull();
  });

  it("lets No answer at once, before the moment has passed", async () => {
    vi.useFakeTimers();
    render(takeOnCard());

    fireEvent.click(screen.getByRole("button", { name: "No" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.request).toHaveBeenCalledWith("exec.approval.resolve", {
      id: "hidden-approval-id",
      decision: "deny",
    });
  });

  it("keeps Once off until a box that scrolls has been scrolled to its end", async () => {
    vi.useFakeTimers();
    fakeOverflowingBox();
    render(takeOnCard());
    const block = document.querySelector("[data-exec-approval-command]") as HTMLElement;
    const scrollTo = (top: number) => {
      Object.defineProperty(block, "scrollTop", { value: top, configurable: true });
      fireEvent.scroll(block);
    };

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(screen.getByRole("button", { name: "Once" })).toBeDisabled();
    expect(screen.getByText("Scroll to the end of the command to answer.")).toBeInTheDocument();

    scrollTo(250);
    expect(screen.getByRole("button", { name: "Once" })).toBeDisabled();

    scrollTo(500);
    expect(screen.getByRole("button", { name: "Once" })).toBeEnabled();
    expect(document.querySelector("[data-exec-approval-read-to-end]")).toBeNull();
  });

  it("still waits out the moment when the box was scrolled to its end early", async () => {
    vi.useFakeTimers();
    fakeOverflowingBox();
    render(takeOnCard());
    const block = document.querySelector("[data-exec-approval-command]") as HTMLElement;

    Object.defineProperty(block, "scrollTop", { value: 500, configurable: true });
    fireEvent.scroll(block);
    expect(screen.getByRole("button", { name: "Once" })).toBeDisabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(screen.getByRole("button", { name: "Once" })).toBeEnabled();
  });

  // Arc lead's rulings, 27 Nov 2026: the take-on card asks about the work,
  // under a shield, with no link to the agent's permission mode.
  it("asks whether the agent can take on the work, under a shield and with no mode link", () => {
    vi.useFakeTimers();
    render(takeOnCard({ agentId: "mai", permissionMode: "most-things" }));

    expect(screen.getByRole("group", { name: "Can Mai take on this work?" })).toBeInTheDocument();
    expect(screen.getByText("Can Mai take on this work?")).toBeInTheDocument();
    expect(document.querySelector("[data-exec-approval-take-on-icon]")).not.toBeNull();
    expect(document.querySelector("[data-program-icon]")).toBeNull();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(document.querySelector("[data-exec-approval-permissions-link]")).toBeNull();
  });

  it("draws the runtime's escapes muted and the words around them plain", () => {
    vi.useFakeTimers();
    const command = [
      "Can Mai send this to Claude Code?",
      "fix the login\\n page\\tnow \\\\ and\\u{200B}done",
      "Reason: Ada asked in a direct message.",
    ].join("\n");
    render(takeOnCard({ agentId: "mai", command }));

    const block = document.querySelector("[data-exec-approval-command]") as HTMLElement;
    // Every character is still there, the real breaks as breaks.
    expect(block.textContent).toBe(command);
    const escapes = Array.from(block.querySelectorAll("[data-exec-approval-escape]"));
    expect(escapes.map((escape) => escape.textContent)).toEqual(["\\n", "\\t", "\\\\", "\\u{200B}"]);
    for (const escape of escapes) expect(escape).toHaveClass("text-muted-foreground");
    // The plain words are not inside a muted mark.
    const words = Array.from(block.childNodes).filter((node) => node.nodeType === Node.TEXT_NODE);
    expect(words.map((node) => node.textContent).join("")).toContain("fix the login");
    expect(words.map((node) => node.textContent).join("")).toContain("Reason: Ada asked in a direct message.");
  });

  it("reads an escaped backslash before an n as a backslash and a plain n", () => {
    vi.useFakeTimers();
    render(takeOnCard({ command: "C:\\\\new" }));

    const block = document.querySelector("[data-exec-approval-command]") as HTMLElement;
    const escapes = Array.from(block.querySelectorAll("[data-exec-approval-escape]"));
    expect(escapes.map((escape) => escape.textContent)).toEqual(["\\\\"]);
    expect(block.textContent).toBe("C:\\\\new");
  });

  it("leaves every other card as it was: one line, and Once at once", () => {
    vi.useFakeTimers();
    render(takeOnCard({ openCommand: undefined }));

    expect(screen.getByText("Can Nova run this command?")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Change what Nova can run/ })).toBeInTheDocument();
    expect(document.querySelector("[data-exec-approval-take-on-icon]")).toBeNull();
    expect(document.querySelector("[data-program-icon]")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Show the whole command" })).toBeInTheDocument();
    expect(document.querySelector("[data-exec-approval-command]")).toHaveClass("truncate");
    expect(screen.getByRole("button", { name: "Once" })).toBeEnabled();
    // Only the expiry timer: no moment is armed.
    expect(vi.getTimerCount()).toBe(1);
  });
});

/**
 * After a reload the rollup keeps only the latest entry for a card: the
 * operator's answer, or the follow-up that says how the command ended.
 */
describe("the approval card after a reload", () => {
  it("reads an answer given elsewhere as one line", () => {
    render(card({ event: "resolved", decision: "allow-always", command: "python3 x.py", programs: ["python3"] }));

    expect(screen.getByRole("status")).toHaveTextContent("Always: python3");
  });

  it("reads the follow-up with its answer as one line", () => {
    render(card({ event: "completed", decision: "allow-once", command: "python3 x.py", exitCode: 0 }));

    expect(screen.getByRole("status")).toHaveTextContent("Once: python3 x.py");
    expect(screen.queryByText("Model-only completion detail")).not.toBeInTheDocument();
  });

  it("reads an operator's No as a No", () => {
    render(card({ event: "denied", command: "rsync -a a b", reason: "user-denied" }));

    expect(screen.getByRole("status")).toHaveTextContent("No: rsync -a a b");
    expect(screen.queryByText(/Expired/)).not.toBeInTheDocument();
  });

  it("reads an expiry as an expiry, not a No, and names the command", () => {
    const expiredAtMs = Date.now() - 4 * 60 * 1000;
    render(card({ event: "expired", command: "echo probe", reason: "approval-timeout", expiredAtMs }));

    expect(screen.getByText(expiredApprovalMessage(expiredAtMs))).toBeInTheDocument();
    expect(screen.getByText("echo probe")).toBeInTheDocument();
    expect(screen.queryByText(/^No:/)).not.toBeInTheDocument();
  });
});
