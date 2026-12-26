/** @vitest-environment jsdom */

/**
 * The runs table of the Scheduled pages (components/cron/CronRunHistory.tsx).
 * On a job's page a run opens in place to everything it recorded, and a deep
 * link (`/cron/<jobId>/<runTs>`) opens and marks its run even when it is past
 * the first page. Across jobs (the list's Recent runs) every run links to its
 * job's page at that run.
 */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeAll, describe, expect, it, vi } from "vitest";

import CronRunHistory from "@/components/cron/CronRunHistory";
import type { CronRunLogEntry } from "@/components/cron/cron-utils";

beforeAll(() => {
  // jsdom has no layout; the deep link scrolls its run into view.
  Element.prototype.scrollIntoView = vi.fn();
});

const NOW = Date.UTC(2026, 9, 13, 12, 0, 0);

function entry(ts: number, overrides: Partial<CronRunLogEntry> = {}): CronRunLogEntry {
  return { jobId: "job-one", jobName: "Daily review", ts, action: "finished", status: "ok", ...overrides };
}

describe("CronRunHistory on a job's page", () => {
  it("opens a run in place with its result, error, model and transcript", async () => {
    const loadRuns = vi.fn(async () => ({
      entries: [
        entry(NOW - 60_000, {
          status: "error",
          error: "Model refused the request",
          summary: "Partial **notes**",
          model: "gpt-6",
          provider: "openai",
          durationMs: 42_000,
          sessionKey: "agent:main:cron:job-one:run:1",
          deliveryStatus: "not-delivered",
        }),
      ],
      total: 1,
      hasMore: false,
    }));
    render(<CronRunHistory jobId="job-one" loadRuns={loadRuns} now={NOW} />, { wrapper: MemoryRouter });

    const run = await screen.findByRole("button", { name: "Failed" });
    expect(run).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Not delivered · Model refused the request")).toBeInTheDocument();
    fireEvent.click(run);

    expect(run).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("openai/gpt-6")).toBeInTheDocument();
    expect(screen.getByText("Model refused the request", { selector: ".notice-text" })).toBeInTheDocument();
    expect(screen.getByText("notes").tagName).toBe("STRONG");
    expect(screen.getByRole("link", { name: /Open chat transcript/ })).toHaveAttribute(
      "href",
      "/chat/agent/main/cron/job-one/run/1",
    );
  });

  it("says why a model of the job's list was refused, on a run that ended well", async () => {
    const notice = "Arc didn't run claude-cli/opus. Pick a model on one of the pool's accounts.";
    const loadRuns = vi.fn(async () => ({ entries: [entry(NOW - 60_000, { modelNotice: notice })], total: 1, hasMore: false }));
    render(<CronRunHistory jobId="job-one" loadRuns={loadRuns} now={NOW} />, { wrapper: MemoryRouter });
    fireEvent.click(await screen.findByRole("button", { name: "Done" }));
    expect(screen.getByText(notice, { selector: ".notice-text" })).toBeInTheDocument();
  });

  it("loads older pages until the deep-linked run appears, then opens and marks it", async () => {
    const target = NOW - 5 * 60_000;
    const loadRuns = vi.fn(async ({ offset = 0 }: { offset?: number }) => (
      offset === 0
        ? { entries: [entry(NOW - 60_000)], total: 2, hasMore: true }
        : { entries: [entry(target, { summary: "The one we want" })], total: 2, hasMore: false }
    ));
    render(
      <CronRunHistory jobId="job-one" loadRuns={loadRuns} highlightTs={target} now={NOW} />,
      { wrapper: MemoryRouter },
    );

    expect(await screen.findByText("The one we want", { selector: "p" })).toBeInTheDocument();
    expect(loadRuns).toHaveBeenCalledWith(expect.objectContaining({ id: "job-one", scope: "job", offset: 1 }));
    const marked = document.querySelector(`[data-run-ts="${target}"]`);
    expect(marked?.className).toContain("inset_0_0_0_1.5px");
    expect(within(marked as HTMLElement).getByRole("button", { name: "Done" })).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalled());
  });

  it("filters by status through the dropdown's value", async () => {
    const loadRuns = vi.fn(async () => ({ entries: [], total: 0, hasMore: false }));
    render(<CronRunHistory jobId="job-one" loadRuns={loadRuns} now={NOW} />, { wrapper: MemoryRouter });

    expect(await screen.findByText("No runs yet")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Run status" })).toHaveTextContent("All runs");
    expect(loadRuns).toHaveBeenLastCalledWith(expect.objectContaining({ status: "all", limit: 20 }));
  });
});

describe("CronRunHistory across jobs", () => {
  it("links every run to its job's page at that run", async () => {
    const ts = NOW - 2 * 60 * 60_000;
    const loadRuns = vi.fn(async () => ({
      entries: [entry(ts, { jobId: "job/two", jobName: "Weekly digest", summary: "All good\nmore" })],
      total: 1,
      hasMore: false,
    }));
    render(
      <CronRunHistory jobId={null} loadRuns={loadRuns} title="Recent runs" pageSize={8} now={NOW} />,
      { wrapper: MemoryRouter },
    );

    const link = await screen.findByRole("link", { name: "Weekly digest" });
    expect(link).toHaveAttribute("href", `/cron/job%2Ftwo/${ts}`);
    expect(screen.getByText("Done · All good")).toBeInTheDocument();
    expect(screen.getByText("2h ago")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Recent runs" })).toBeInTheDocument();
    await waitFor(() => expect(loadRuns).toHaveBeenCalledWith(expect.objectContaining({ scope: "all", limit: 8 })));
  });
});
