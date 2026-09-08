/**
 * `flow_runs_list` tells its caller how much of the page it could not read.
 *
 * int-9 on mai (abnormality 4): one truncated stored payload made every page of
 * 400 rows or more answer `{"status":"error","error":"list_failed","message":
 * "Unterminated string in JSON at position 4497"}`. The store now skips such a
 * row; these pin the other half, that the tool serves the readable rows AND
 * says how many are missing. A short page nobody was told about is the same
 * fault this surface was fixed for in 0.3.211: silently answering a different
 * question from the one that was asked.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UnreadableRun } from "../../../flowdown/store/runs.js";

type ListRunsParams = { onUnreadableRun?: (skipped: UnreadableRun) => void };

/** Rows the fake store can read; anything else it reports through the callback. */
let readable: { id: string }[] = [];
let unreadable: UnreadableRun[] = [];

const listRuns = vi.fn((params: ListRunsParams) => {
  for (const row of unreadable) {
    params.onUnreadableRun?.(row);
  }
  return readable;
});

vi.mock("../../../flowdown/store/runs.js", () => ({
  clearRuns: vi.fn(() => ({ deleted: 0, skipped: 0, eventsDeleted: 0, waitsDeleted: 0 })),
  getRun: vi.fn(() => null),
  getRunTree: vi.fn(() => ({ runs: [], events: [] })),
  listEvents: vi.fn(() => []),
  listRuns,
}));

const { createFlowRunsListTool } = await import("./flowRunsTool.js");

type ToolResult = { status: string; count?: number; skippedUnreadable?: number; [k: string]: unknown };

async function list(): Promise<ToolResult> {
  return (await createFlowRunsListTool().execute("call-1", {})) as ToolResult;
}

beforeEach(() => {
  listRuns.mockClear();
  readable = [];
  unreadable = [];
});

describe("flow_runs_list with unreadable rows", () => {
  it("serves the readable rows and counts the ones it skipped", async () => {
    readable = [{ id: "run-good-1" }, { id: "run-good-2" }];
    unreadable = [{ runId: "run-bad", error: "Unterminated string in JSON at position 4497" }];

    const result = await list();

    expect(result.status).toBe("ok");
    expect(result.count).toBe(2);
    expect(result.skippedUnreadable).toBe(1);
    expect((result.runs as { id: string }[]).map((r) => r.id)).toEqual(["run-good-1", "run-good-2"]);
  });

  it("does not answer list_failed when a row cannot be read", async () => {
    readable = [{ id: "run-good-1" }];
    unreadable = [{ runId: "run-bad", error: "Unterminated string in JSON at position 4497" }];

    const result = await list();

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe("error");
  });

  it("counts every skipped row, not just the first", async () => {
    readable = [{ id: "run-good-1" }];
    unreadable = [
      { runId: "run-bad-1", error: "Unterminated string in JSON" },
      { runId: "run-bad-2", error: "Unexpected end of JSON input" },
    ];

    expect((await list()).skippedUnreadable).toBe(2);
  });

  it("says nothing about skipping when the whole page reads", async () => {
    readable = [{ id: "run-good-1" }];

    const result = await list();

    expect(result.count).toBe(1);
    expect(result).not.toHaveProperty("skippedUnreadable");
  });
});
