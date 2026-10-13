/** @vitest-environment jsdom */

import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import CronRunHistory from "@/components/cron/CronRunHistory";
import type { CronRunLogEntry } from "@/components/cron/cron-utils";

type RunsResult = {
  entries: CronRunLogEntry[];
  total: number;
  hasMore: boolean;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function run(jobId: string, jobName: string, ts: number): CronRunLogEntry {
  return { ts, jobId, jobName, action: "finished", status: "ok" };
}

describe("CronRunHistory request races", () => {
  it("clears the prior scope immediately and ignores a response from the abandoned scope", async () => {
    const selectedProjectResult: RunsResult = {
      entries: [run("selected-job", "Selected job", 1)],
      total: 1,
      hasMore: false,
    };
    const loadSelectedProject = vi.fn(async () => selectedProjectResult);
    const allProjects = deferred<RunsResult>();
    const loadAllProjects = vi.fn(() => allProjects.promise);
    const latestSelectedResult: RunsResult = {
      entries: [run("latest-selected-job", "Latest selected job", 3)],
      total: 1,
      hasMore: false,
    };
    const loadLatestSelectedProject = vi.fn(async () => latestSelectedResult);

    const view = render(
      <CronRunHistory
        jobId={null}
        loadRuns={loadSelectedProject}
      />,
      // Across jobs each run is a link to its job's page.
      { wrapper: MemoryRouter },
    );

    expect(await screen.findByText("Selected job")).toBeInTheDocument();

    view.rerender(
      <CronRunHistory
        jobId={null}
        loadRuns={loadAllProjects}
      />,
    );

    expect(screen.queryByText("Selected job")).not.toBeInTheDocument();
    expect(screen.getByText("Loading runs...")).toBeInTheDocument();
    await waitFor(() => expect(loadAllProjects).toHaveBeenCalledTimes(1));

    view.rerender(
      <CronRunHistory
        jobId={null}
        loadRuns={loadLatestSelectedProject}
      />,
    );

    expect(await screen.findByText("Latest selected job")).toBeInTheDocument();

    await act(async () => {
      allProjects.resolve({
        entries: [run("global-job", "Stale global job", 2)],
        total: 1,
        hasMore: false,
      });
      await allProjects.promise;
    });

    expect(screen.getByText("Latest selected job")).toBeInTheDocument();
    expect(screen.queryByText("Stale global job")).not.toBeInTheDocument();
  });
});
