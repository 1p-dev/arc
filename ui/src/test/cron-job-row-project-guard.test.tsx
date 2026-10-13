/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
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

describe("CronJobRow project guard", () => {
  it("disables Clone with the exact project-choice reason while Edit stays enabled", async () => {
    const onEdit = vi.fn();
    const onClone = vi.fn();
    render(
      <MemoryRouter>
        <ul>
          <CronJobRow
            job={JOB}
            now={Date.now()}
            onToggle={vi.fn()}
            onRun={vi.fn()}
            onEdit={onEdit}
            onClone={onClone}
            cloneDisabled
            cloneDisabledReason="Choose a project to create one"
            onRequestDelete={vi.fn()}
          />
        </ul>
      </MemoryRouter>,
    );

    await act(async () => {
      fireEvent.keyDown(screen.getByRole("button", { name: "Actions for Daily review" }), {
        key: "Enter",
        code: "Enter",
      });
      await Promise.resolve();
    });

    const edit = await screen.findByRole("menuitem", { name: "Edit" });
    // The menu carries everything the row's own controls do, for a phone,
    // where the switch and Run now are folded into it.
    expect(screen.getByRole("menuitem", { name: "Run now" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Pause" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Open" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
    const clone = screen.getByRole("menuitem", { name: /Clone/ });
    expect(edit).not.toHaveAttribute("data-disabled");
    expect(clone).toHaveAttribute("data-disabled");
    expect(clone).toHaveTextContent("Choose a project to create one");

    fireEvent.click(edit);
    expect(onEdit).toHaveBeenCalledOnce();
    expect(onClone).not.toHaveBeenCalled();
  });
});
