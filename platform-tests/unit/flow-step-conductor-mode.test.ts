/**
 * flow_step CONDUCTOR mode (v6 conductor cutover, Option A). A spawned
 * llm-stepped run (the conductor backbone) reports its step outcomes through
 * flow_step too, but its control loop lives in the spawned process — so flow_step
 * must NOT drive the in-memory inline loop for it. Instead it completes the
 * conductor's open ask (markCompleted + publish ask.completed), which resumes the
 * backbone. These tests drive the real flow_step tool against a seeded
 * llm-stepped run + ask (throwaway SQLite) and assert the routing.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import { createRun } from "../../runtime/src/flowdown/store/runs.js";
import { createAsk, listAsks } from "../../runtime/src/flowdown/runtime/pending-asks.js";
import { createFlowStepTool } from "../../runtime/src/agents/tools/flowdown/flow-step.js";

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "fs-conductor-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try { nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true }); } catch { /* best effort */ }
});

function newRun(shape: "llm-stepped" | "state-machine") {
  return createRun({
    flowName: `cond-${shape}`,
    flowPath: `/tmp/cond.flow.md`,
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" },
    agentId: "main",
    sessionId: `sess_${Math.random().toString(36).slice(2, 8)}`,
    workspaceId: "ws_test",
    projectId: DEFAULT_PROJECT_ID,
    shape,
  } as any);
}

function seedAsk(runId: string, correlationId: string, step: string) {
  return createAsk({
    correlationId,
    kind: "human",
    ownerRunId: runId,
    ownerStep: step,
    target: { kind: "session", sessionKey: "drv" },
    goal: `do step ${step}`,
    schema: { type: "object", additionalProperties: true },
    idleTimeoutMs: 60_000,
    hardTimeoutMs: 60_000,
  });
}

// flow_step returns the MCP {content:[{type:"text",text:JSON}]} shape.
function unwrap(res: any) {
  const text = res?.content?.[0]?.text;
  return typeof text === "string" ? JSON.parse(text) : res;
}

const tool = () => createFlowStepTool("/tmp/ws", "main");

describe("flow_step conductor mode", () => {
  it("a complete report on an llm-stepped run completes the conductor's open ask", async () => {
    const run = newRun("llm-stepped");
    seedAsk(run.id, "cor_1", "Greet");

    const out = unwrap(await tool().execute("t", { action: "complete", runId: run.id, result: "said hi" }));
    expect(out).toMatchObject({ conductor: true, reported: "complete", correlationId: "cor_1" });

    const ask = listAsks({ ownerRunId: run.id })[0];
    expect(ask.status).toBe("completed");
    expect((ask.resultPayload as any)?.action).toBe("complete");
    expect((ask.resultPayload as any)?.result).toBe("said hi");
  });

  it("a branch report carries the branchId through to the conductor payload", async () => {
    const run = newRun("llm-stepped");
    seedAsk(run.id, "cor_b", "Check");
    const out = unwrap(await tool().execute("t", { action: "branch", runId: run.id, branchId: "b0", result: "took if" }));
    expect(out).toMatchObject({ conductor: true, reported: "branch" });
    const ask = listAsks({ ownerRunId: run.id })[0];
    expect((ask.resultPayload as any)?.branchId).toBe("b0");
  });

  it("whereami does NOT complete the ask (the conductor owns the briefing)", async () => {
    const run = newRun("llm-stepped");
    seedAsk(run.id, "cor_w", "Greet");
    const out = unwrap(await tool().execute("t", { action: "whereami", runId: run.id }));
    expect(out).toMatchObject({ conductor: true });
    // The ask must still be open — whereami is a refresh, not a report.
    expect(listAsks({ ownerRunId: run.id })[0].status).not.toBe("completed");
  });

  it("a report with no open ask is rejected (already reported / not yet injected)", async () => {
    const run = newRun("llm-stepped"); // no ask seeded
    const out = unwrap(await tool().execute("t", { action: "complete", runId: run.id, result: "x" }));
    expect(out.error).toBe("no_open_step");
  });

  it("a state-machine run is NOT treated as a conductor run (no in-memory inline run either)", async () => {
    const run = newRun("state-machine");
    seedAsk(run.id, "cor_sm", "X");
    const out = unwrap(await tool().execute("t", { action: "complete", runId: run.id, result: "x" }));
    // The key property: it is NOT conductor-routed (shape != llm-stepped), so the
    // ask is left untouched and the report falls through to the inline handler
    // (which errors, since there is no in-memory inline run for this id).
    expect(out.error).toBeTruthy();
    expect(out.conductor).toBeUndefined();
    expect(listAsks({ ownerRunId: run.id })[0].status).not.toBe("completed");
  });
});
