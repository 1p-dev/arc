/** @vitest-environment jsdom */

/**
 * "Enabled" and "Disabled" are the field's words, not the person's. The row
 * switch names the action it will take, so a screen reader announces "Pause
 * Daily review" rather than a bare checkbox, and the filter and the expander
 * call a stopped task paused.
 */

import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/RowActionsMenu", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/RowActionsMenu")>();
  return {
    ...actual,
    RowActionsContextMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  };
});

import CronJobRow from "@/components/cron/CronJobRow";

const JOB = {
  id: "job-one",
  name: "Daily review",
  enabled: true,
  createdAtMs: 1,
  updatedAtMs: 1,
  schedule: { kind: "every" as const, everyMs: 60_000 },
  sessionTarget: "isolated" as const,
  wakeMode: "now" as const,
  payload: { kind: "agentTurn" as const, message: "Review" },
  state: {},
};

function renderRow(enabled: boolean) {
  return render(
    <MemoryRouter>
      <ul>
        <CronJobRow
          job={{ ...JOB, enabled }}
          now={Date.now()}
          onToggle={vi.fn()}
          onRun={vi.fn()}
          onEdit={vi.fn()}
          onClone={vi.fn()}
          onRequestDelete={vi.fn()}
        />
      </ul>
    </MemoryRouter>,
  );
}

describe("scheduled task pause/resume labels", () => {
  it("offers to pause a running task, naming the task", () => {
    renderRow(true);
    const toggle = screen.getByRole("switch", { name: "Pause Daily review" });
    expect(toggle).toHaveAttribute("title", "Pause");
    expect(toggle).toBeChecked();
  });

  it("offers to resume a paused task", () => {
    renderRow(false);
    const toggle = screen.getByRole("switch", { name: "Resume Daily review" });
    expect(toggle).toHaveAttribute("title", "Resume");
    expect(toggle).not.toBeChecked();
  });

  it("keeps the backend wording out of the row", () => {
    const { container } = renderRow(false);
    expect(container.textContent).not.toMatch(/disabled/i);
  });
});
