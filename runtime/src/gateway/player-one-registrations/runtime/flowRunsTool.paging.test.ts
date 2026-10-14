import { validateToolArguments, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A paging bound the caller can trust, and ONE contract for every caller.
 *
 * The 0.3.210 shakedown of tenant-1a2b3c4e (abnormality 5) called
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
 *
 * The int-9 probe of 0.3.211 (FAIL 2) then found the fix contradicting itself:
 * the same commit declared `maximum` on the parameter schema, the model runner
 * validates against that schema BEFORE `execute` runs, and so a model asking
 * for 100,000 rows was REFUSED (`must be <= 500`) by the very tool whose clamp
 * exists to serve it. Only a non-schema caller (`/tools/invoke`) ever reached
 * the clamp. There are two paths to this tool and they must agree, so these
 * suites drive BOTH: `throughSchema` runs the real pi-ai validator over the
 * tool's declared parameters first, exactly as the model runner does; the
 * direct helpers call `execute` with no schema in the way.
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

/** What a caller ends up with, whichever path it came down. */
type Verdict = { served: true; result: ToolResult } | { served: false; message: string };

type FlowRunsTool = {
  name: string;
  parameters: unknown;
  execute: (id: string, params: Record<string, unknown>) => Promise<unknown>;
};

/**
 * The model path: the parameter schema first, then `execute` on what survives.
 *
 * `validateToolArguments` is the real producer of the sentence the int-9 probe
 * read on mai (`@earendil-works/pi-ai/dist/utils/validation.js`); it throws
 * before any Player One code sees the call, which is why a schema keyword and the
 * tool's own reading of the same parameter cannot disagree without one of them
 * becoming unreachable.
 */
async function throughSchema(tool: FlowRunsTool, args: Record<string, unknown>): Promise<Verdict> {
  let validated: Record<string, unknown>;
  try {
    validated = validateToolArguments(
      { parameters: tool.parameters } as unknown as Tool,
      {
        name: tool.name,
        arguments: args,
      } as unknown as ToolCall,
    ) as Record<string, unknown>;
  } catch (e) {
    return { served: false, message: e instanceof Error ? e.message : String(e) };
  }
  const result = (await tool.execute("call-1", validated)) as ToolResult;
  return result.status === "error" ? { served: false, message: String(result.message) } : { served: true, result };
}

/** The direct path, as `/tools/invoke` dispatches it: no schema, straight to `execute`. */
async function direct(tool: FlowRunsTool, args: Record<string, unknown>): Promise<Verdict> {
  const result = (await tool.execute("call-1", args)) as ToolResult;
  return result.status === "error" ? { served: false, message: String(result.message) } : { served: true, result };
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

/**
 * One contract, both paths.
 *
 * int-9 FAIL 2: `maximum` on the schema and `Math.min(raw, max)` in the tool
 * are two different answers to the same question. The schema wins for a model,
 * so `flow_runs_list({limit: 100000})` was refused `must be <= 500` and the
 * clamp was dead code for every model caller. The floor is the opposite case --
 * `minimum` and the tool's `invalid_param` both refuse, so they agree, and the
 * schema simply refuses earlier and more cheaply.
 */
describe("flow_runs_list: the model path and the direct path agree", () => {
  const cases: { args: Record<string, unknown>; served: boolean; note: string }[] = [
    { args: { limit: -5 }, served: false, note: "negative limit" },
    { args: { limit: 0 }, served: false, note: "zero limit" },
    { args: { limit: 2.5 }, served: false, note: "fractional limit" },
    { args: { offset: -1 }, served: false, note: "negative offset" },
    { args: { limit: 501 }, served: true, note: "one over the ceiling" },
    { args: { limit: 100_000 }, served: true, note: "far over the ceiling" },
    { args: { limit: 10, offset: 20 }, served: true, note: "inside the range" },
    { args: {}, served: true, note: "nothing asked for" },
  ];

  for (const { args, served, note } of cases) {
    it(`${served ? "serves" : "refuses"} ${note} down both paths`, async () => {
      const viaSchema = await throughSchema(createFlowRunsListTool() as FlowRunsTool, args);
      listRuns.mockClear();
      const viaInvoke = await direct(createFlowRunsListTool() as FlowRunsTool, args);

      expect(viaSchema.served).toBe(served);
      expect(viaInvoke.served).toBe(viaSchema.served);
      if (!served) {
        // Both refusals name the parameter, so the caller can act on either.
        const named = Object.keys(args)[0];
        expect((viaSchema as { message: string }).message).toContain(named);
        expect((viaInvoke as { message: string }).message).toContain(named);
      }
    });
  }

  it("serves a far-over-the-ceiling limit clamped, not refused, to a model", async () => {
    const verdict = await throughSchema(createFlowRunsListTool() as FlowRunsTool, { limit: 100_000 });

    expect(verdict.served).toBe(true);
    expect(listRuns).toHaveBeenCalledWith(expect.objectContaining({ limit: 500 }));
  });

  it("declares no ceiling on the schema, so the clamp is the only ceiling", () => {
    const properties = (createFlowRunsListTool().parameters as { properties: Record<string, object> }).properties;

    // Re-adding `maximum` here re-arms int-9 FAIL 2: the validator would refuse
    // the value before `execute` could clamp it.
    expect(properties.limit).not.toHaveProperty("maximum");
    expect(properties.offset).not.toHaveProperty("maximum");
    // The floor stays: the schema and the tool both refuse it, so they agree.
    expect(properties.limit).toMatchObject({ type: "integer", minimum: 1 });
    expect(properties.offset).toMatchObject({ type: "integer", minimum: 0 });
  });

  it("still tells the model where the ceiling is, in the description", () => {
    const properties = (createFlowRunsListTool().parameters as { properties: Record<string, { description: string }> })
      .properties;

    expect(properties.limit.description).toContain("500");
  });
});

describe("flow_runs_events: the model path and the direct path agree", () => {
  const cases: { args: Record<string, unknown>; served: boolean; note: string }[] = [
    { args: { limit: -5 }, served: false, note: "negative limit" },
    { args: { limit: 2.5 }, served: false, note: "fractional limit" },
    { args: { limit: 10_001 }, served: true, note: "one over the ceiling" },
    { args: { limit: 999_999 }, served: true, note: "far over the ceiling" },
  ];

  for (const { args, served, note } of cases) {
    it(`${served ? "serves" : "refuses"} ${note} down both paths`, async () => {
      const withRun = { runId: "run-1", ...args };
      const viaSchema = await throughSchema(createFlowRunsEventsTool() as FlowRunsTool, withRun);
      listEvents.mockClear();
      const viaInvoke = await direct(createFlowRunsEventsTool() as FlowRunsTool, withRun);

      expect(viaSchema.served).toBe(served);
      expect(viaInvoke.served).toBe(viaSchema.served);
    });
  }

  it("serves a far-over-the-ceiling limit clamped, not refused, to a model", async () => {
    const verdict = await throughSchema(createFlowRunsEventsTool() as FlowRunsTool, {
      runId: "run-1",
      limit: 999_999,
    });

    expect(verdict.served).toBe(true);
    expect(listEvents).toHaveBeenCalledWith(expect.objectContaining({ limit: 10_000 }));
  });

  it("declares no ceiling on the schema, so the clamp is the only ceiling", () => {
    const properties = (createFlowRunsEventsTool().parameters as { properties: Record<string, object> }).properties;

    expect(properties.limit).not.toHaveProperty("maximum");
    expect(properties.limit).toMatchObject({ type: "integer", minimum: 1 });
  });
});
