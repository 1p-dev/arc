/** @vitest-environment jsdom */

// The job task board's third column holds four statuses -- done, failed,
// dropped and cancelled -- and used to be titled "Done". A failed task under a
// heading that says "Done" reads as a bug in the board, and a dropped or
// cancelled one reads as a success that never happened. The column is now
// "Finished", and every card in it carries its own outcome badge so the result
// is read off the card. These assertions pin both halves.

import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

const retryTask = vi.fn().mockResolvedValue({ ok: true });

vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => ({ retryTask }),
}));

import JobTaskBoard from "@/components/JobTaskBoard";
import type { Run, Task } from "@/gateway/jobsApi";

const RUN_ID = "run-1";

function task(id: string, title: string, status: Task["status"]): Task {
  return {
    id,
    jobId: "job-1",
    runId: RUN_ID,
    title,
    description: "",
    status,
    dependsOn: [],
    createdBy: "coordinator",
    createdAt: "2026-09-01T09:00:00.000Z",
  };
}

const RUN: Run = {
  id: RUN_ID,
  jobId: "job-1",
  instruction: "Ship the thing",
  status: "active",
  createdAt: "2026-09-01T09:00:00.000Z",
} as Run;

const TASKS: Task[] = [
  task("t-pending", "Waiting to start", "pending"),
  task("t-claimed", "Being worked on", "claimed"),
  task("t-done", "Succeeded cleanly", "done"),
  task("t-failed", "Blew up halfway", "failed"),
  task("t-dropped", "Not needed after all", "dropped"),
  task("t-cancelled", "Stopped by the operator", "cancelled"),
];

function renderBoard(tasks: Task[] = TASKS) {
  return render(
    <MemoryRouter>
      <JobTaskBoard tasks={tasks} allTasks={tasks} runs={[RUN]} jobId="job-1" />
    </MemoryRouter>,
  );
}

describe("job task board finished column", () => {
  it("names the third column Finished, not Done", () => {
    renderBoard();

    const headings = screen
      .getAllByRole("heading", { level: 3 })
      .map((heading) => heading.textContent);

    expect(headings).toEqual(["Pending", "In Progress", "Finished"]);
    expect(headings).not.toContain("Done");
    expect(screen.queryByTestId("task-column-done")).toBeNull();
  });

  it("puts every task that did not succeed in Finished, each with its own outcome badge", () => {
    renderBoard();

    const finished = screen.getByTestId("task-column-finished");

    // The four terminal statuses live here together...
    expect(within(finished).getByText("Succeeded cleanly")).toBeInTheDocument();
    expect(within(finished).getByText("Blew up halfway")).toBeInTheDocument();
    expect(within(finished).getByText("Not needed after all")).toBeInTheDocument();
    expect(within(finished).getByText("Stopped by the operator")).toBeInTheDocument();

    // ...and each one says which of the four it was. "Done" is now a badge on
    // the one task that actually succeeded, rather than a heading over all four.
    expect(within(finished).getByText("Done")).toBeInTheDocument();
    expect(within(finished).getByText("Failed")).toBeInTheDocument();
    expect(within(finished).getByText("Dropped")).toBeInTheDocument();
    expect(within(finished).getByText("Cancelled")).toBeInTheDocument();

    // Exactly one Failed chip: the outcome badge comes from one place now, so
    // the card is not double-labelled.
    expect(within(finished).getAllByText("Failed")).toHaveLength(1);

    expect(within(finished).getByText("4")).toBeInTheDocument();
  });

  it("keeps the unfinished columns unchanged and keeps Retry on a failed task", () => {
    renderBoard();

    const pending = screen.getByTestId("task-column-pending");
    expect(within(pending).getByText("Waiting to start")).toBeInTheDocument();

    const inProgress = screen.getByTestId("task-column-in-progress");
    expect(within(inProgress).getByText("Being worked on")).toBeInTheDocument();

    const finished = screen.getByTestId("task-column-finished");
    expect(within(finished).getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  it("counts the columns from the task statuses, so the totals still add up", () => {
    renderBoard();

    const counts = ["pending", "in-progress", "finished"].map((id) =>
      within(screen.getByTestId(`task-column-${id}`)).getByRole("heading", { level: 3 })
        .parentElement?.lastElementChild?.textContent,
    );

    expect(counts).toEqual(["1", "1", "4"]);
    expect(counts.reduce((sum, n) => sum + Number(n), 0)).toBe(TASKS.length);
  });
});
