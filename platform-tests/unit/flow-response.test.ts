/**
 * Unit tests for the flow_response tool (v6 run identity).
 *
 * flow_response completes a run's open ask, authenticated by the run's private
 * KEY and addressed by its short CODE. The security contract is the point:
 *   - the right key completes the ask (and the run would resume),
 *   - a wrong key is rejected and the ask stays open,
 *   - an unknown code is rejected,
 *   - quoting the code without the key authorises nothing.
 *
 * Throwaway SQLite via setDbPathForTests — never touches the real db.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import { createRun, getRunKey } from "../../runtime/src/flowdown/store/runs.js";
import { createAsk, getAskByCorrelationId } from "../../runtime/src/flowdown/runtime/pending-asks.js";
import { createFlowResponseTool } from "../../runtime/src/gateway/player-one-registrations/runtime/flowResponseTool.js";

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-response-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function seedRunWithOpenAsk() {
  const run = createRun({
    flowName: "resp-test",
    flowPath: "/tmp/resp-test.flow.md",
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" },
    agentId: "main",
    sessionId: `sess_${Math.random().toString(36).slice(2, 10)}`,
    workspaceId: "ws_test",
    projectId: DEFAULT_PROJECT_ID,
    shape: "agent",
  });
  const ask = createAsk({
    correlationId: `cor_${Math.random().toString(36).slice(2, 10)}`,
    kind: "human",
    ownerRunId: run.id,
    target: { kind: "channel", channel: "email", to: "someone@example.test" },
    schema: { type: "object", additionalProperties: true },
    idleTimeoutMs: 60_000,
    hardTimeoutMs: 60_000,
  });
  return { run, ask };
}

const tool = createFlowResponseTool();

describe("flow_response — run identity auth", () => {
  it("mints a key and a code on the run", () => {
    const { run } = seedRunWithOpenAsk();
    expect(run.runCode).toMatch(/^FL\d{4,6}$/);
    // The key is readable through the dedicated accessor and NOWHERE else --
    // not off the run object, not even the one createRun just returned.
    expect(run).not.toHaveProperty("runKey");
    expect(getRunKey(run.id)).toMatch(/^frk_[0-9a-f]{48}$/);
  });

  it("completes the open ask when the key is correct", async () => {
    const { run, ask } = seedRunWithOpenAsk();
    const res: any = await tool.execute("t", {
      code: run.runCode,
      key: getRunKey(run.id),
      result: { answer: "yes" },
    });
    expect(res.status).toBe("ok");
    expect(res.correlationId).toBe(ask.correlationId);
    expect(getAskByCorrelationId(ask.correlationId)?.status).toBe("completed");
  });

  it("rejects a wrong key and leaves the ask open", async () => {
    const { run, ask } = seedRunWithOpenAsk();
    const res: any = await tool.execute("t", {
      code: run.runCode,
      key: "frk_" + "0".repeat(48),
      result: { answer: "no" },
    });
    expect(res.status).toBe("error");
    expect(res.error).toBe("unauthorized");
    expect(getAskByCorrelationId(ask.correlationId)?.status).toBe("open");
  });

  it("rejects an unknown code", async () => {
    const res: any = await tool.execute("t", {
      code: "FL0000",
      key: "frk_whatever",
      result: {},
    });
    expect(res.status).toBe("error");
    expect(res.error).toBe("unknown_code");
  });

  it("reports no_open_ask when the run has nothing awaiting", async () => {
    const run = createRun({
      flowName: "resp-test-2",
      flowPath: "/tmp/resp-test-2.flow.md",
      inputs: {},
      triggeredBy: { kind: "manual", ref: "test" },
      agentId: "main",
      sessionId: `sess_${Math.random().toString(36).slice(2, 10)}`,
      workspaceId: "ws_test",
      projectId: DEFAULT_PROJECT_ID,
    });
    const res: any = await tool.execute("t", {
      code: run.runCode,
      key: getRunKey(run.id),
      result: {},
    });
    expect(res.status).toBe("error");
    expect(res.error).toBe("no_open_ask");
  });
});
