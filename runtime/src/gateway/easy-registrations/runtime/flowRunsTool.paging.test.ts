import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A paging bound the caller can trust.
 *
 * The 0.3.210 shakedown of ai.host.example.com (abnormality 5) called
 * `flow_runs_list({limit: -5})` and got `ok`. The store folds a non-positive
 * limit to 1 (`Math.min(Math.max(limit ?? 50, 1), 500)`), so the call served a
 * single row and said nothing about the number it had been handed: the caller
 * reads one run as the answer to the question they asked. Silently answering a
 * different question is worse than refusing.
 *
 * The rule these pin: above the ceiling, clamp -- "give me everything" is a
 * fair thing to ask and the ceiling is the honest answer. At or below the
 * floor, refuse and name the parameter, because no honest answer exists.
 *
 * `flow_runs_events` is the sibling on the same surface and had the same hole.
 */

const listRuns = vi.fn(() => []);
const listEvents = vi.fn(() => []);

vi.mock("../../../flowdown/store/runs.js", () => ({
  clearRuns: vi.fn(() => ({ deleted: 0, skipped: 0, eventsDeleted: 0, waitsDeleted: 0 })),
  getRun: vi.fn(() => null),
  getRunTree: vi.fn(() => ({ runs: [], events: [] })),
  listEvents,
  listRuns,
}));

const { createFlowRunsEventsTool, createFlowRunsListTool } = await import("./flowRunsTool.js");

type ToolResult = { status: string; error?: string; message?: string; [k: string]: unknown };

async function listWith(params: Record<string, unknown>): Promise<ToolResult> {
  return (await createFlowRunsListTool().execute("call-1", params)) as ToolResult;
}

async function eventsWith(params: Record<string, unknown>): Promise<ToolResult> {
  return (await createFlowRunsEventsTool().execute("call-1", { runId: "run-1", ...params })) as ToolResult;
}

beforeEach(() => {
  listRuns.mockClear();
  listEvents.mockClear();
});

describe("flow_runs_list paging bounds", () => {
  it("refuses a negative limit by name rather than serving one row", async () => {
    const result = await listWith({ limit: -5 });

    expect(result.status).toBe("error");
    expect(result.error).toBe("invalid_param");
    expect(result.message).toContain("limit");
    expect(result.message).toContain("-5");
    expect(listRuns).not.toHaveBeenCalled();
  });

  it("refuses a zero limit", async () => {
    const result = await listWith({ limit: 0 });

    expect(result.status).toBe("error");
    expect(result.message).toContain("limit");
    expect(listRuns).not.toHaveBeenCalled();
  });

  it("refuses a limit that is not a whole number", async () => {
    const result = await listWith({ limit: 2.5 });

    expect(result.status).toBe("error");
    expect(result.message).toContain("limit");
    expect(listRuns).not.toHaveBeenCalled();
  });

  it("refuses a negative offset by name", async () => {
    const result = await listWith({ offset: -1 });

    expect(result.status).toBe("error");
    expect(result.message).toContain("offset");
    expect(listRuns).not.toHaveBeenCalled();
  });

  it("clamps a limit above the ceiling to the ceiling", async () => {
    const result = await listWith({ limit: 5000 });

    expect(result.status).toBe("ok");
    expect(listRuns).toHaveBeenCalledWith(expect.objectContaining({ limit: 500 }));
  });

  it("passes a limit inside the range through unchanged", async () => {
    const result = await listWith({ limit: 10, offset: 20 });

    expect(result.status).toBe("ok");
    expect(listRuns).toHaveBeenCalledWith(expect.objectContaining({ limit: 10, offset: 20 }));
  });

  it("leaves the defaults to the store when nothing is asked for", async () => {
    const result = await listWith({});

    expect(result.status).toBe("ok");
    expect(listRuns).toHaveBeenCalledWith(expect.objectContaining({ limit: undefined, offset: undefined }));
  });
});

describe("flow_runs_events paging bounds", () => {
  it("refuses a negative limit by name", async () => {
    const result = await eventsWith({ limit: -5 });

    expect(result.status).toBe("error");
    expect(result.error).toBe("invalid_param");
    expect(result.message).toContain("limit");
    expect(listEvents).not.toHaveBeenCalled();
  });

  it("clamps a limit above the ceiling to the ceiling", async () => {
    const result = await eventsWith({ limit: 999_999 });

    expect(result.status).toBe("ok");
    expect(listEvents).toHaveBeenCalledWith(expect.objectContaining({ limit: 10_000 }));
  });
});
