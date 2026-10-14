import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import {
  getWorkerRunBySession,
  listWorkerRuns,
  markWorkerEndedFromHook,
  markWorkerTerminal,
  pruneOldTerminalWorkerRuns,
  recordWorkerSpawn,
  recordWorkerSpawnResult,
  workerCancellationRequested,
} from "./worker-ledger.js";

let tmpDir: string;
let tmpDb: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "worker-ledger-"));
  tmpDb = nodePath.join(tmpDir, "test.db");
  setOrchestrationDbPathForTests(tmpDb);
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("worker ledger", () => {
  it("persists worker identity across DB reconnects", () => {
    recordWorkerSpawn({
      jobId: "job-1",
      runId: "run-1",
      taskId: "task-1",
      agentId: "coder",
      workerSessionKey: "agent:coder:subagent:worker-1",
      parentSessionKey: "agent:coordinator:subagent:coord-1",
      coordinatorSessionKey: "agent:coordinator:subagent:coord-1",
      spawnIdempotencyKey: "spawn-1",
    });
    recordWorkerSpawnResult("agent:coder:subagent:worker-1", "run-player-one-1");

    closeOrchestrationDb();
    setOrchestrationDbPathForTests(tmpDb);

    const rows = listWorkerRuns({ jobId: "job-1" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      jobId: "job-1",
      runId: "run-1",
      taskId: "task-1",
      agentId: "coder",
      workerSessionKey: "agent:coder:subagent:worker-1",
      subagentRunId: "run-player-one-1",
      status: "running",
    });
  });

  it("marks known workers from subagent_ended hooks without requiring task tool calls", () => {
    recordWorkerSpawn({
      jobId: "job-2",
      runId: "run-2",
      taskId: "task-2",
      agentId: "coder",
      workerSessionKey: "agent:coder:subagent:worker-2",
    });

    markWorkerEndedFromHook({
      targetSessionKey: "agent:coder:subagent:worker-2",
      runId: "run-player-one-2",
      outcome: "error",
      error: "provider rate limit",
      endedAt: Date.now(),
    });

    expect(getWorkerRunBySession("agent:coder:subagent:worker-2")).toMatchObject({
      status: "failed",
      subagentRunId: "run-player-one-2",
      error: "provider rate limit",
    });
  });

  it("records cancellation intent and lets callers detect late worker mutations", () => {
    recordWorkerSpawn({
      jobId: "job-3",
      runId: "run-3",
      taskId: "task-3",
      agentId: "coder",
      workerSessionKey: "agent:coder:subagent:worker-3",
    });

    markWorkerTerminal({
      workerSessionKey: "agent:coder:subagent:worker-3",
      status: "cancelled",
      error: "operator stop",
    });

    expect(workerCancellationRequested("agent:coder:subagent:worker-3")).toBe(true);
  });

  it("prunes only old terminal rows beyond the retention window", () => {
    recordWorkerSpawn({
      jobId: "job-4",
      runId: "run-4",
      taskId: "task-old",
      agentId: "coder",
      workerSessionKey: "agent:coder:subagent:old-terminal",
    });
    recordWorkerSpawn({
      jobId: "job-4",
      runId: "run-4",
      taskId: "task-live",
      agentId: "coder",
      workerSessionKey: "agent:coder:subagent:live",
    });
    recordWorkerSpawn({
      jobId: "job-4",
      runId: "run-4",
      taskId: "task-recent",
      agentId: "coder",
      workerSessionKey: "agent:coder:subagent:recent-terminal",
    });
    markWorkerTerminal({
      workerSessionKey: "agent:coder:subagent:old-terminal",
      status: "done",
      endedAt: new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString(),
    });
    markWorkerTerminal({
      workerSessionKey: "agent:coder:subagent:recent-terminal",
      status: "done",
      endedAt: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString(),
    });

    const result = pruneOldTerminalWorkerRuns(90);

    expect(result.deleted).toBe(1);
    expect(getWorkerRunBySession("agent:coder:subagent:old-terminal")).toBeNull();
    expect(getWorkerRunBySession("agent:coder:subagent:recent-terminal")).toMatchObject({
      status: "done",
    });
    expect(getWorkerRunBySession("agent:coder:subagent:live")).toMatchObject({
      status: "spawning",
    });
  });
});
