/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { NowContext } from "@/components/assistant-ui/thread/contexts";
import { MessageTime } from "@/components/assistant-ui/thread/message-parts";
import { ProgressLog, ProgressLogToggle } from "@/components/assistant-ui/thread/ProgressLog";
import { TurnLogRule, TurnReminderRows } from "@/components/assistant-ui/thread/TurnLogRule";
import type { ProgressEntry } from "@/lib/progress-entries";
import type { TurnReminder } from "@/lib/thread-layout";

const NOW = new Date("2026-12-14T16:59:00Z");

describe("collapsed silent-turn time range and reminders detail", () => {
  it("formats a range when start and end differ, and collapses identical labels to one", () => {
    const start = new Date(NOW.getTime() - 105 * 60_000);
    const end = new Date(NOW.getTime() - 49 * 60_000);
    const { rerender, container } = render(
      <NowContext.Provider value={NOW}>
        <MessageTime date={start} until={end} />
      </NowContext.Provider>,
    );
    expect(container.textContent).toContain("–49m ago");

    const same = new Date(NOW.getTime() - 49 * 60_000 + 5_000);
    rerender(
      <NowContext.Provider value={NOW}>
        <MessageTime date={end} until={same} />
      </NowContext.Provider>,
    );
    expect(container.textContent).toBe("49m ago");
  });

  it("renders reminder count in ProgressLog header and reminder rows inside TurnLogRule and trailingReminders", () => {
    const entries: ProgressEntry[] = [
      { id: "s1:0", kind: "tool", label: "Read journal", status: "done" },
      { id: "s2:0", kind: "tool", label: "Search memory", status: "done" },
    ];
    const r1: TurnReminder = { id: "rem-1", label: "Coder check: repo search and seats", at: NOW.getTime() - 90 * 60_000, beforeRowId: "s2" };
    const r2: TurnReminder = { id: "rem-2", label: "Coder check: trailing", at: NOW.getTime() - 50 * 60_000 };
    const rules = new Map([
      ["s1:0", <TurnLogRule key="s1:0" at={NOW.getTime() - 105 * 60_000} usage={{ input: 1000, output: 200 }} />],
      ["s2:0", <TurnLogRule key="s2:0" at={NOW.getTime() - 87 * 60_000} usage={{ input: 500, output: 100 }} reminders={[r1]} />],
    ]);

    render(
      <NowContext.Provider value={NOW}>
        <ProgressLog
          entries={entries}
          rules={rules}
          reminderCount={2}
          trailingReminders={<TurnReminderRows reminders={[r2]} />}
          open
          id="log-1"
        />
      </NowContext.Provider>,
    );

    expect(screen.getByText("2 reminders")).toBeInTheDocument();
    expect(screen.getByText("Coder check: repo search and seats")).toBeInTheDocument();
    expect(screen.getByText("Coder check: trailing")).toBeInTheDocument();
    expect(document.querySelectorAll("[data-turn-log-reminder]")).toHaveLength(2);
  });

  it("labels ProgressLogToggle with reminders when a silent turn has zero steps", () => {
    render(
      <ProgressLogToggle count={0} reminderCount={2} open={false} onToggle={() => {}} controlsId="log-0" />,
    );
    expect(screen.getByRole("button", { name: /2 reminders/ })).toHaveTextContent("2 reminders");
  });
});
