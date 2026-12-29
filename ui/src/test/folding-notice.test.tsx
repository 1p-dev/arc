import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Clock } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SystemNoticeCard, parseSystemEventCard } from "@/components/assistant-ui/thread/cards";
import { NowContext } from "@/components/assistant-ui/thread/contexts";
import { FoldingNotice } from "@/components/assistant-ui/thread/folding-notice";
import { formatClockTime } from "@/components/assistant-ui/thread/utils";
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

const INITIAL_INNER_WIDTH = window.innerWidth;

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: /max-width:\s*639px/.test(query) ? width < 640 : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
}

afterEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: INITIAL_INNER_WIDTH });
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

  it("draws a notice's time on the line before the arrow, updates with NowContext, and keeps hover text", () => {
    const at = new Date(2026, 11, 25, 11, 40, 0);
    const now1 = new Date(2026, 11, 25, 11, 40, 20);
    const now2 = new Date(2026, 11, 25, 11, 45, 0);

    const { rerender, container } = render(
      <NowContext.Provider value={now1}>
        {parseSystemEventCard(`[cron:0f3e2a1b Morning brief] ${INSTRUCTION}`, at)}
      </NowContext.Provider>,
    );

    const timeEl = container.querySelector("time[data-notice-time]");
    expect(timeEl).not.toBeNull();
    expect(timeEl).toHaveTextContent("just now");
    expect(timeEl).toHaveAttribute("datetime", at.toISOString());
    expect(timeEl).toHaveAttribute("title", at.toLocaleString());
    // Heard once in the toggle's accessible name, with no second copy in the DOM.
    const toggle = screen.getByRole("button");
    expect(toggle.textContent?.match(/just now/g)).toHaveLength(1);
    expect(container.querySelectorAll("time")).toHaveLength(1);

    rerender(
      <NowContext.Provider value={now2}>
        {parseSystemEventCard(`[cron:0f3e2a1b Morning brief] ${INSTRUCTION}`, at)}
      </NowContext.Provider>,
    );
    expect(container.querySelector("time[data-notice-time]")).toHaveTextContent("5m ago");
  });

  it("keeps the time in the same column when a notice has nothing to open, and leaves timeless notices without one", () => {
    const at = new Date(2026, 11, 25, 10, 30, 0);
    const now = new Date(2026, 11, 25, 11, 45, 0);
    const { container } = render(
      <NowContext.Provider value={now}>
        {parseSystemEventCard("System: [2026-10-08 09:00] The backup finished", at)}
        {parseSystemEventCard("SENTRY_OK", at)}
        <SystemNoticeCard
          system={{ type: "scheduled-task-alert", severity: "warn", data: { jobName: "Morning brief", outcome: "failed", failureCount: 4 } }}
          text="For the agent."
        />
        <SystemNoticeCard
          system={{ type: "tool-guard", severity: "warn", data: { toolName: "read" } }}
          text="The platform detected a runaway tool-failure loop and stepped in."
        />
        <SystemNoticeCard
          system={{ type: "harness-model", severity: "info", data: { source: "ignored-rule-model" } }}
          text="The coder is answering with Model A."
        />
      </NowContext.Provider>,
    );

    // System event (no arrow) + Sentry OK carry their time on the line; the three SystemNoticeCards carry none.
    const times = container.querySelectorAll("time[data-notice-time]");
    expect(times).toHaveLength(2);
    // The System event header keeps the trailing w-3 arrow slot after the uncut time so times align down the stack.
    const sysTime = times[0]!;
    const sysLine = sysTime.parentElement!;
    expect(sysTime.className).toContain("shrink-0");
    expect(sysTime.className).toContain("whitespace-nowrap");
    expect(sysLine.lastElementChild?.className).toContain("w-3");
    expect(sysLine.children[1]?.className).toContain("flex-1");
    expect(sysLine.children[1]?.className).toContain("truncate");
  });

  it("ignores an invalid Date without throwing", () => {
    const { container } = render(<>{parseSystemEventCard("[cron:0f3e2a1b Morning brief]", new Date(Number.NaN))}</>);
    expect(container.querySelector("time")).toBeNull();
  });

  describe("below sm width on notices from another day", () => {
    const YESTERDAY = new Date(2026, 11, 24, 10, 30, 0);
    const NOW = new Date(2026, 11, 25, 11, 45, 0);
    const shortDate = (date: Date) => date.toLocaleDateString([], { day: "numeric", month: "short" });
    const SHORT_DATE = shortDate(YESTERDAY);
    const FULL_TIME = formatClockTime(YESTERDAY, NOW);

    it("shows only the short date on the line when cut on a phone, keeps full time for screen readers, and shows full time last when opened", () => {
      setViewportWidth(390);
      widths(400, 120);
      const { container } = render(
        <NowContext.Provider value={NOW}>
          {parseSystemEventCard(
            "System: [2026-10-08 09:00] A scheduled reminder has been triggered. The reminder content is:\n\nCall the venue about the Friday booking.\n\nHandle this reminder now.",
            YESTERDAY,
          )}
        </NowContext.Provider>,
      );

      const timeEl = container.querySelector("time[data-notice-time]");
      expect(timeEl).not.toBeNull();
      expect(timeEl).toHaveAttribute("datetime", YESTERDAY.toISOString());
      expect(timeEl).toHaveAttribute("title", YESTERDAY.toLocaleString());
      expect(timeEl?.querySelector("[aria-hidden='true']")).toHaveTextContent(SHORT_DATE);
      expect(timeEl?.querySelector(".sr-only")).toHaveTextContent(FULL_TIME);

      const toggle = screen.getByRole("button");
      fireEvent.click(toggle);
      const textContainer = bodyOf(toggle).querySelector(".notice-text");
      expect(textContainer?.lastElementChild).toHaveAttribute("data-notice-full-time");
      expect(textContainer?.lastElementChild).toHaveTextContent(FULL_TIME);
    });

    it("keeps the arrow and opens to the full time on a phone even when the beside-text fits", () => {
      setViewportWidth(390);
      widths(100, 300);
      const { container } = render(
        <NowContext.Provider value={NOW}>
          {parseSystemEventCard("System: [2026-10-08 09:00] The backup finished", YESTERDAY)}
        </NowContext.Provider>,
      );

      const timeEl = container.querySelector("time[data-notice-time]");
      expect(timeEl?.querySelector("[aria-hidden='true']")).toHaveTextContent(SHORT_DATE);
      expect(timeEl?.querySelector(".sr-only")).toHaveTextContent(FULL_TIME);

      // Arrow stays even though text fits, because the opened body holds the full time.
      const toggle = screen.getByRole("button");
      fireEvent.click(toggle);
      const body = bodyOf(toggle);
      expect(body).toHaveTextContent("The backup finished");
      expect(body.querySelector(".notice-text")?.lastElementChild).toHaveTextContent(FULL_TIME);
    });

    it("leaves today's notices unchanged on a phone", () => {
      setViewportWidth(390);
      widths(100, 300);
      const earlierToday = new Date(2026, 11, 25, 8, 0, 0);
      const { container } = render(
        <NowContext.Provider value={NOW}>
          {parseSystemEventCard("System: [2026-10-08 09:00] The backup finished", earlierToday)}
        </NowContext.Provider>,
      );

      const timeEl = container.querySelector("time[data-notice-time]");
      expect(timeEl).toHaveTextContent(formatClockTime(earlierToday, NOW));
      expect(timeEl?.querySelector(".sr-only")).toBeNull();
      expect(screen.queryByRole("button")).toBeNull();
      expect(container.querySelector("[data-notice-full-time]")).toBeNull();
    });

    it("leaves other-day notices unchanged on wide screens", () => {
      setViewportWidth(1280);
      widths(100, 300);
      const { container } = render(
        <NowContext.Provider value={NOW}>
          {parseSystemEventCard("System: [2026-10-08 09:00] The backup finished", YESTERDAY)}
        </NowContext.Provider>,
      );

      const timeEl = container.querySelector("time[data-notice-time]");
      expect(timeEl).toHaveTextContent(FULL_TIME);
      expect(timeEl?.querySelector(".sr-only")).toBeNull();
      expect(screen.queryByRole("button")).toBeNull();
      expect(container.querySelector("[data-notice-full-time]")).toBeNull();
    });

    it("keeps the full time on a phone when a notice has no grey beside-text", () => {
      setViewportWidth(390);
      const { container } = render(
        <NowContext.Provider value={NOW}>
          {parseSystemEventCard("System: [2026-10-08 09:00] An async command you ran earlier has completed.", YESTERDAY)}
          <FoldingNotice tone="info" icon={<Clock aria-hidden="true" />} label="Title alone" time={YESTERDAY} />
        </NowContext.Provider>,
      );

      const times = container.querySelectorAll("time[data-notice-time]");
      expect(times).toHaveLength(2);
      for (const el of times) {
        expect(el).toHaveTextContent(FULL_TIME);
        expect(el.querySelector(".sr-only")).toBeNull();
      }
      expect(screen.queryByRole("button")).toBeNull();
    });

    it("switches via NowContext when midnight turns today's notice into yesterday's", () => {
      setViewportWidth(390);
      widths(100, 300);
      const noticeAt = new Date(2026, 11, 25, 10, 30, 0);
      const beforeMidnight = new Date(2026, 11, 25, 23, 59, 0);
      const afterMidnight = new Date(2026, 11, 26, 0, 1, 0);

      const { rerender, container } = render(
        <NowContext.Provider value={beforeMidnight}>
          {parseSystemEventCard("System: [2026-10-08 09:00] The backup finished", noticeAt)}
        </NowContext.Provider>,
      );

      expect(container.querySelector("time[data-notice-time]")).toHaveTextContent(
        formatClockTime(noticeAt, beforeMidnight),
      );
      expect(screen.queryByRole("button")).toBeNull();

      rerender(
        <NowContext.Provider value={afterMidnight}>
          {parseSystemEventCard("System: [2026-10-08 09:00] The backup finished", noticeAt)}
        </NowContext.Provider>,
      );

      const timeEl = container.querySelector("time[data-notice-time]");
      expect(timeEl?.querySelector("[aria-hidden='true']")).toHaveTextContent(shortDate(noticeAt));
      expect(timeEl?.querySelector(".sr-only")).toHaveTextContent(formatClockTime(noticeAt, afterMidnight));
      const toggle = screen.getByRole("button");
      fireEvent.click(toggle);
      expect(bodyOf(toggle).querySelector(".notice-text")?.lastElementChild).toHaveTextContent(
        formatClockTime(noticeAt, afterMidnight),
      );
    });
  });
});
