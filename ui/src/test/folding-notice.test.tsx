import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SystemNoticeCard, parseSystemEventCard } from "@/components/assistant-ui/thread/cards";
import { registerScrollerHold } from "@/lib/keep-in-place";

/**
 * A notice in the chat is one line, with the rest behind an arrow (thread/folding-notice.tsx): a scheduled task's
 * whole instruction used to fill the screen. An arrow shows only where something is hidden, and what a person has to
 * do about a notice is never behind one.
 */

const INSTRUCTION = Array.from({ length: 30 }, (_, i) => `${i + 1}. Look at list ${i + 1} and note what changed.`).join("\n");

const scheduledTask = () => render(<>{parseSystemEventCard(`[cron:0f3e2a1b Morning brief] ${INSTRUCTION}`)}</>);
const bodyOf = (toggle: HTMLElement) => document.getElementById(toggle.getAttribute("aria-controls") ?? "") as HTMLElement;
const alert = (data: Record<string, unknown>) =>
  render(
    <SystemNoticeCard
      system={{ type: "scheduled-task-alert", severity: "warn", data: { jobName: "Morning brief", outcome: "failed", ...data } }}
      text="For the agent."
    />,
  );

/** jsdom lays nothing out: every line is `text` wide in a box `box` wide. */
function widths(text: number, box: number) {
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(text);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(box);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a folding notice", () => {
  it("arrives closed for a scheduled task with a long instruction, and opens and closes", async () => {
    scheduledTask();
    const toggle = screen.getByRole("button", { name: "Scheduled task Morning brief" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(bodyOf(toggle)).toHaveClass("invisible");
    expect(bodyOf(toggle).style.height).toBe("0px");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(bodyOf(toggle)).not.toHaveClass("invisible");
    expect(bodyOf(toggle)).toHaveTextContent("30. Look at list 30 and note what changed.");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await waitFor(() => expect(bodyOf(toggle)).toHaveClass("invisible"));
  });

  it("has no arrow where nothing is hidden", () => {
    render(
      <>
        {parseSystemEventCard("[cron:0f3e2a1b Morning brief]")}
        {parseSystemEventCard("System: [2026-10-08 09:00] The backup finished")}
        <SystemNoticeCard system={{ type: "harness-model", severity: "info" }} text="Model set for this chat." />
      </>,
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("gets its arrow when the line cuts its text, and keeps it while open", () => {
    widths(900, 300);
    const text = "This conversation moved from the bakery's project to the project of the two market stalls.";
    render(<SystemNoticeCard system={{ type: "system-notice", severity: "info", data: { source: "project-assignment" } }} text={text} />);
    const toggle = screen.getByRole("button", { name: "Whole notice" });
    expect(screen.getByText(text)).toHaveClass("truncate");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(text)).not.toHaveClass("truncate");
  });

  it("shows a name the line cuts whole when it is opened", () => {
    widths(900, 300);
    scheduledTask();
    const toggle = screen.getByRole("button");
    fireEvent.click(toggle);
    expect(bodyOf(toggle)).toHaveTextContent(/^Morning brief1\. Look/);
  });

  it("says what failed in the line, with the count behind the arrow", () => {
    alert({ failureCount: 4 });
    const toggle = screen.getByRole("button", { name: "Morning brief did not finish" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(bodyOf(toggle)).toHaveTextContent("4 failures since it last worked.");
  });

  it("never folds what the person has to do, nor a notice with a button of its own", () => {
    alert({ failureCount: 1, acted: true });
    expect(screen.getByText(/run it again from its page/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();

    widths(900, 300);
    render(
      <>
        <SystemNoticeCard system={{ type: "usage-notice", severity: "warn" }} text="82% of this plan is used." />
        <SystemNoticeCard
          system={{ type: "operator-request", severity: "info", data: { requestId: "req-1", uiMessage: "Question from Example" } }}
          text="For the agent."
        />
      </>,
    );
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Open in Inbox"]);
  });

  it.each([
    ["system-notice", "operator-question-open", "This question is still open: “Send it today?”. If you had answered it, please answer again, here or in the Inbox."],
    ["system-notice", "account-pools", "This chat runs on Arc: the pool doesn't allow the coder. For a new chat to run on it, wait until the sign-in is free again."],
    ["harness-model", "ignored-rule-model", "A routing rule names Model B, but it isn't used. To use it, set it as the agent's model."],
    ["account-failover", undefined, "Work hit its limit; moved this turn to Side projects. The account serving now bills per use."],
    ["harness-model", "model-not-used", "The coder doesn't offer Model B, so it keeps its own default. Pick one it offers."],
  ])("keeps a %s about %s whole, though it is sent as news", (type, source, text) => {
    widths(900, 300);
    render(<SystemNoticeCard system={{ type, severity: "info", data: { source } }} text={text} />);
    expect(screen.getByText(text)).not.toHaveClass("truncate");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    ["a refused key", "error", "refused"],
    ["a mailbox that stopped", "error", "parked"],
    ["a mailbox on a long wait", "warn", "cooldown"],
    ["a failed sign-in", "error", "failed"],
    ["a connection that waits for the person", "info", "waiting"],
  ] as const)("keeps the words of %s in view", (_, severity, status) => {
    widths(900, 300);
    const text = "The account needs you: check its settings and save it.";
    render(<SystemNoticeCard system={{ type: "connection-status", severity, data: { provider: "Example Mail", status } }} text={text} />);
    expect(screen.getByText(text)).not.toHaveClass("truncate");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("folds a connection that is only news", () => {
    widths(900, 300);
    render(
      <SystemNoticeCard
        system={{ type: "connection-status", severity: "info", data: { provider: "Example Mail", status: "connected" } }}
        text="Example Mail connected as shop@example.com"
      />,
    );
    expect(screen.getByRole("button")).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps a cut name in an open notice when the window grows, and drops the arrow once closed", () => {
    // The browser says when a line's width changes; jsdom has no such thing.
    const watching = new Set<() => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly tell: () => void) {}
        observe() {
          watching.add(this.tell);
        }
        disconnect() {
          watching.delete(this.tell);
        }
      },
    );
    widths(900, 300);
    render(<>{parseSystemEventCard("[cron:0f3e2a1b Morning brief for the bakery and its two market stalls]")}</>);
    expect(watching.size).toBeGreaterThan(0);
    const toggle = screen.getByRole("button");
    fireEvent.click(toggle);
    widths(200, 300);
    act(() => watching.forEach((tell) => tell()));
    expect(bodyOf(toggle)).toHaveTextContent("Morning brief for the bakery and its two market stalls");
    fireEvent.click(toggle);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("has the thread leave the view where it is while one opens", async () => {
    const skipFollow = vi.fn();
    render(
      <div data-testid="scroller" style={{ overflowY: "auto" }}>
        {parseSystemEventCard(`[cron:0f3e2a1b Morning brief] ${INSTRUCTION}`)}
      </div>,
    );
    const off = registerScrollerHold(screen.getByTestId("scroller"), { skipFollow, extendBottom: vi.fn() });
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(skipFollow).toHaveBeenCalled());
    off();
  });
});
