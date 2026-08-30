/**
 * Characterisation pins for the `flow_step` INLINE lifecycle -- the half of the
 * tool no suite covered. `flow-step-conductor-mode.test.ts` drives the spawned
 * conductor routing and `flow-step-resolve-next.test.ts` drives the pure
 * `resolveNext`; between them the whole in-memory run -- start, advance, branch,
 * fail, retry, return, stop, whereami and the briefing itself -- was unpinned.
 *
 * Chunk 17, lane 17B. Written green against the module in `plugin/src`, then repointed with it at
 * `easyclaw/src/agents/tools/flowdown/flow-step.ts`,
 * then repointed with it at `easyclaw/src/agents/tools/flowdown/flow-step.ts`.
 *
 * What these pin is the CONDUCTOR CONTRACT: the harness owns control flow and
 * the LLM never picks the next step. Every field below is text an agent reads
 * and acts on -- the scope guidance that says "do NOT do X yet" is the whole
 * anti-drift mechanism, and the terse/full briefing choice is what stops a tight
 * re-loop re-priming the session. A silent change to either reads as an agent
 * that wandered, never as a failed call.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const workspaceFindByLocalPath = vi.hoisted(() => vi.fn());
const workspaceGet = vi.hoisted(() => vi.fn());
const requireWorkspaceAccess = vi.hoisted(() => vi.fn());

vi.mock("../../easyclaw/src/workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/workspaces/manager.js")>()),
  workspaceFindByLocalPath,
  workspaceGet,
}));
vi.mock("../../easyclaw/src/workspaces/access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/workspaces/access.js")>()),
  requireWorkspaceAccess,
}));

import { createFlowStepTool } from "../../easyclaw/src/agents/tools/flowdown/flow-step.js";

let workspaceDir: string;

const LINEAR = `# Flow: linear

> Do two things in order.

## Shape

\`llm-stepped\`

## Description

A two-step flow.

## Steps

### Gather the facts

Read the ticket and note what it asks for.

> **Hint:** the ticket id is in the inputs.

### Write the reply

Draft a reply from the facts.
`;

function seedFlow(name: string, source: string): void {
  const dir = join(workspaceDir, "flows", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "FLOW.md"), source, "utf8");
}

/**
 * A UNIQUE workspace id per case, and this is not tidiness. `resolveFlow`
 * caches a name-to-entry index KEYED BY WORKSPACE ID, so a second case reusing
 * one id against a fresh temp directory resolves against the previous case's
 * index -- which reads as `flow_not_found` for a flow that is plainly on disk,
 * or as a briefing built from the previous case's file.
 */
let workspaceId: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "flow-step-inline-"));
  workspaceId = `ws-${basename(workspaceDir)}`;
  workspaceFindByLocalPath.mockReset();
  workspaceGet.mockReset();
  requireWorkspaceAccess.mockReset();
  const workspace = { id: workspaceId, localPath: workspaceDir };
  workspaceFindByLocalPath.mockResolvedValue(workspace);
  workspaceGet.mockResolvedValue(workspace);
  requireWorkspaceAccess.mockResolvedValue({ workspace });
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

const tool = () => createFlowStepTool(workspaceDir, "main", "agent:main:test");

/**
 * flow_step answers in the MCP `{content:[{type:"text",text:JSON}]}` envelope,
 * for both success and refusal. Unwrapping here keeps every assertion below
 * about the payload the agent actually reads.
 */
async function call(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = (await tool().execute("call", params)) as {
    content?: { type: string; text: string }[];
  };
  const text = res?.content?.[0]?.text;
  return typeof text === "string"
    ? (JSON.parse(text) as Record<string, unknown>)
    : (res as unknown as Record<string, unknown>);
}

async function startLinear(): Promise<Record<string, unknown>> {
  seedFlow("linear", LINEAR);
  return call({ action: "start", flowName: "linear", inputs: { ticket: "T-1" } });
}

describe("flow_step: the tool's advertised identity", () => {
  it("keeps its name, label and the seven actions", () => {
    const t = tool();
    expect(t.name).toBe("flow_step");
    expect(t.label).toBe("Flow Step");
    expect(t.parameters.properties.action.enum).toEqual([
      "start",
      "complete",
      "fail",
      "branch",
      "stop",
      "return",
      "whereami",
    ]);
    expect(t.parameters.required).toEqual(["action"]);
  });

  it("refuses an action outside the set", async () => {
    expect(await call({ action: "teleport" })).toMatchObject({ error: "invalid_action" });
  });
});

describe("flow_step start: resolving the flow and its Workspace", () => {
  it("requires a flow name", async () => {
    expect(await call({ action: "start" })).toMatchObject({ error: "missing_flow_name" });
  });

  it("reports no workspace for the agent's directory, and says how to fix it", async () => {
    workspaceFindByLocalPath.mockResolvedValue(undefined);
    const result = await call({ action: "start", flowName: "linear" });
    expect(result).toMatchObject({ error: "workspace_not_found" });
    expect(String(result.message)).toContain("Pass workspaceId to target one explicitly.");
  });

  it("names the id when an explicit workspaceId does not resolve", async () => {
    workspaceGet.mockResolvedValue(undefined);
    const result = await call({ action: "start", flowName: "linear", workspaceId: "other" });
    expect(result).toMatchObject({
      error: "workspace_not_found",
      message: "No workspace 'other'.",
    });
    expect(workspaceFindByLocalPath).not.toHaveBeenCalled();
  });

  it("requires use access on the resolved Workspace", async () => {
    requireWorkspaceAccess.mockRejectedValue(new Error("workspace_access_denied"));
    expect(await call({ action: "start", flowName: "linear" })).toMatchObject({
      error: "workspace_access_denied",
    });
  });

  it("asks for use, not manage", async () => {
    await startLinear();
    expect(requireWorkspaceAccess).toHaveBeenCalledWith(
      workspaceId,
      { agentId: "main", sessionKey: "agent:main:test" },
      "use",
    );
  });

  it("reports a flow it cannot find", async () => {
    expect(await call({ action: "start", flowName: "absent" })).toMatchObject({
      error: "flow_not_found",
    });
  });

  it("refuses a flow with no steps", async () => {
    seedFlow("empty", "# Flow: empty\n\n> Nothing.\n\n## Description\n\nNothing at all.\n");
    expect(await call({ action: "start", flowName: "empty" })).toMatchObject({
      error: "empty_flow",
    });
  });
});

describe("flow_step start: the first briefing", () => {
  it("returns a full briefing for step one and mints an inline run id", async () => {
    const result = await startLinear();
    expect(String(result.runId)).toMatch(/^inline_[0-9a-f]{12}$/);
    expect(result).toMatchObject({
      status: "running",
      progress: "Step 1 of 2",
      step: "Gather the facts",
      inputs: { ticket: "T-1" },
    });
    expect(String(result.body)).toContain("Read the ticket");
  });

  it("carries the scope guidance that names the next step as off limits", async () => {
    const result = await startLinear();
    expect(String(result.scope)).toContain('Focus on: "Gather the facts".');
    expect(String(result.scope)).toContain('Do NOT do "Write the reply" yet');
  });

  it("tells the agent it is on the last step when it is", async () => {
    const first = await startLinear();
    const second = await call({ action: "complete", runId: first.runId, result: "noted" });
    expect(String(second.scope)).toContain("This is the last step.");
    expect(String(second.scope)).not.toContain("Do NOT do");
  });

  it("omits the empty advisory fields rather than sending null", async () => {
    const result = await startLinear();
    expect(result).not.toHaveProperty("notes");
    expect(result).not.toHaveProperty("onError");
    expect(result).not.toHaveProperty("previousResults");
    expect(result).toHaveProperty("hint");
  });
});

describe("flow_step: advancing, and what the harness remembers", () => {
  it("records each step's result and hands the set back on the next briefing", async () => {
    const first = await startLinear();
    const second = await call({ action: "complete", runId: first.runId, result: "the facts" });
    expect(second).toMatchObject({
      progress: "Step 2 of 2",
      step: "Write the reply",
      previousResults: { "Gather the facts": "the facts" },
    });
  });

  it("completes the flow when it falls off the end, and returns every result", async () => {
    const first = await startLinear();
    await call({ action: "complete", runId: first.runId, result: "the facts" });
    const done = await call({ action: "complete", runId: first.runId, result: "the reply" });
    expect(done).toMatchObject({
      status: "completed",
      message: "Flow completed -- all steps done.",
      results: { "Gather the facts": "the facts", "Write the reply": "the reply" },
    });
  });

  it("forgets a terminated run, so a late report is refused rather than resumed", async () => {
    const first = await startLinear();
    await call({ action: "complete", runId: first.runId, result: "a" });
    await call({ action: "complete", runId: first.runId, result: "b" });
    // Refused, but see the defect pinned below for WHICH refusal comes back.
    expect(await call({ action: "complete", runId: first.runId, result: "c" })).toMatchObject({
      error: "internal_error",
    });
  });
});

describe("flow_step: return and stop", () => {
  it("completes with an output on return", async () => {
    const first = await startLinear();
    expect(
      await call({ action: "return", runId: first.runId, result: { ok: true } }),
    ).toMatchObject({
      status: "completed",
      message: "Flow completed via RETURN.",
      output: { ok: true },
    });
  });

  it("stops with the agent's reason, and defaults it when none is given", async () => {
    const a = await startLinear();
    expect(
      await call({ action: "stop", runId: a.runId, reason: "the ticket was closed" }),
    ).toMatchObject({ status: "stopped", reason: "the ticket was closed" });
    const b = await startLinear();
    expect(await call({ action: "stop", runId: b.runId })).toMatchObject({
      status: "stopped",
      reason: "stopped by agent",
    });
  });
});

describe("flow_step: whereami re-anchors without advancing", () => {
  it("re-shows the current step in full and does not move on", async () => {
    const first = await startLinear();
    const again = await call({ action: "whereami", runId: first.runId });
    expect(again).toMatchObject({ progress: "Step 1 of 2", step: "Gather the facts" });
    expect(String(again.body)).toContain("Read the ticket");
  });

  /**
   * The terse briefing is the conductor's anti-repetition half: a step the agent
   * just saw comes back as a pointer by heading, not as the body again. Reached
   * here by failing the step with a retry budget, which re-briefs the SAME step
   * on the next turn.
   */
  it("re-briefs a step the agent just saw as a terse pointer, and whereami forces it back to full", async () => {
    seedFlow(
      "retrying",
      `# Flow: retrying

> One step that may be retried.

## Shape

\`llm-stepped\`

## Description

A retrying flow.

## Steps

### Call the API

Call the upstream API and record the response.

**RETRY:** up to 3 times
`,
    );
    const start = await call({ action: "start", flowName: "retrying" });
    const retried = await call({ action: "fail", runId: start.runId, reason: "a 502" });
    expect(retried).toMatchObject({ retry: true, attempt: 1, maxAttempts: 3 });
    expect(retried).not.toHaveProperty("body");
    expect(String(retried.reminder)).toContain('Do step "Call the API"');

    const forced = await call({ action: "whereami", runId: start.runId });
    expect(String(forced.body)).toContain("Call the upstream API");
  });
});

describe("flow_step fail: the four ways a step failure is handled", () => {
  it("spends the retry budget first, counting down in the guidance", async () => {
    seedFlow(
      "retrying",
      `# Flow: retrying

> One step that may be retried.

## Shape

\`llm-stepped\`

## Description

A retrying flow.

## Steps

### Call the API

Call the upstream API.

**RETRY:** up to 2 times
`,
    );
    const start = await call({ action: "start", flowName: "retrying" });
    const one = await call({ action: "fail", runId: start.runId, reason: "a 502" });
    expect(one).toMatchObject({
      retry: true,
      attempt: 1,
      maxAttempts: 2,
      previousFailure: "a 502",
    });
    expect(String(one.guidance)).toContain("You have 1 retries left.");
    const two = await call({ action: "fail", runId: start.runId, reason: "a 502" });
    expect(two).toMatchObject({ retry: true, attempt: 2 });
    const three = await call({ action: "fail", runId: start.runId, reason: "a 502" });
    expect(three).toMatchObject({ status: "failed" });
  });

  it("hands over to the step's ON ERROR handler and keeps the run alive", async () => {
    seedFlow(
      "handled",
      `# Flow: handled

> One step with a handler.

## Shape

\`llm-stepped\`

## Description

A handled flow.

## Steps

### Call the API

Call the upstream API.

> **ON ERROR:** tell the operator and carry on.
`,
    );
    const start = await call({ action: "start", flowName: "handled" });
    const failed = await call({ action: "fail", runId: start.runId, reason: "a 502" });
    expect(failed).toMatchObject({ errorHandler: true, step: "Call the API", failure: "a 502" });
    expect(String(failed.handler)).toContain("tell the operator");
    // The run survives: the agent follows the handler then reports complete.
    expect(
      await call({ action: "complete", runId: start.runId, result: "told them" }),
    ).toMatchObject({ status: "completed" });
  });

  it("falls back to the flow-level error handler and terminates", async () => {
    seedFlow(
      "flow-handled",
      `# Flow: flow-handled

> One step, one flow-level handler.

## Shape

\`llm-stepped\`

## Description

A flow-handled flow.

## Steps

### Call the API

Call the upstream API.

## On Flow Error

Escalate to the operator and stop.
`,
    );
    const start = await call({ action: "start", flowName: "flow-handled" });
    const failed = await call({ action: "fail", runId: start.runId, reason: "a 502" });
    expect(failed).toMatchObject({ status: "failed", step: "Call the API", failure: "a 502" });
    expect(String(failed.flowErrorHandler)).toContain("Escalate to the operator");
  });

  it("terminates with no handler at all, and says so", async () => {
    const first = await startLinear();
    const failed = await call({
      action: "fail",
      runId: first.runId,
      reason: "the ticket vanished",
    });
    expect(failed).toMatchObject({ status: "failed", failure: "the ticket vanished" });
    expect(String(failed.guidance)).toContain("no error handler");
    // Forgotten, though the refusal code is the observed internal_error above.
    expect(await call({ action: "whereami", runId: first.runId })).toMatchObject({
      error: "internal_error",
    });
  });

  it("defaults the failure reason when the agent gives none", async () => {
    const first = await startLinear();
    expect(await call({ action: "fail", runId: first.runId })).toMatchObject({
      failure: "unknown error",
    });
  });
});

/**
 * OBSERVED DEFECT, pinned rather than fixed -- a move commit is not the place
 * for it, and the fix changes an agent-visible message.
 *
 * `getRunOrFail` answers `err("missing_run_id"| "run_not_found", ...)`, and
 * `err` returns the MCP envelope `{content:[{type,text}]}` -- which has NO
 * top-level `error` key. Every caller sentinels on `if ("error" in run)`, so
 * the check is always false, the envelope is used AS an InlineRun, reading
 * `run.flow` throws, and `execute`'s catch answers `internal_error` with a
 * TypeError message.
 *
 * Both intended codes are therefore UNREACHABLE. What an agent sees when it
 * reports against a run the process has forgotten -- after a gateway restart
 * the in-memory map is empty, which is the common case -- is
 * `internal_error: Cannot read properties of undefined`, not "No active inline
 * run with id X". It cannot tell from that that the right move is to start the
 * flow again.
 *
 * These pin the behaviour as it is, so a future flagged fix flips them loudly.
 */
describe("flow_step: the run-lookup refusals are unreachable (observed defect)", () => {
  it("answers internal_error, not missing_run_id, when the run id is absent", async () => {
    const result = await call({ action: "complete" });
    expect(result).toMatchObject({ error: "internal_error" });
    expect(String(result.message)).toContain("Cannot read properties of undefined");
  });

  it("answers internal_error, not run_not_found, for an unknown run id", async () => {
    const result = await call({ action: "whereami", runId: "inline_deadbeef0000" });
    expect(result).toMatchObject({ error: "internal_error" });
  });

  it("names both unreachable codes in the source, so a fix has something to flip", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(
      new URL("../../easyclaw/src/agents/tools/flowdown/flow-step.ts", import.meta.url),
      "utf-8",
    );
    expect(source).toContain('err("missing_run_id"');
    expect(source).toContain('err("run_not_found"');
  });

  /**
   * The control: the lookup path itself is sound. A VALID run id reaches its
   * briefing, so the three cases above are about the sentinel, not about the
   * map being broken.
   */
  it("still answers a valid run id normally", async () => {
    const first = await startLinear();
    expect(await call({ action: "whereami", runId: first.runId })).toMatchObject({
      step: "Gather the facts",
    });
  });
});
