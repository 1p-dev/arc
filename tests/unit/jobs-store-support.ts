// Shared fixtures for the jobs-store characterisation pins (chunk 15).
//
// The store is the writer of record for jobs, runs, tasks, messages,
// activities and task_sessions in jobs/orchestration.db. These builders make a
// well-shaped row of each so a pin can say what it is actually asserting
// instead of restating twenty defaulted fields.

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import type {
  Job,
  MailboxMessage,
  Run,
  Task,
  TaskActivity,
} from "easy/plugin-sdk/easy-orchestration";

export const T0 = "2026-08-01T00:00:00.000Z";

export function mkJob(id: string, over: Partial<Job> = {}): Job {
  return {
    id,
    title: `Job ${id}`,
    description: "the objective",
    status: "active",
    createdAt: T0,
    updatedAt: T0,
    workspaces: [],
    team: {
      coordinator: { agentId: "coord", role: "coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [],
    ...over,
  };
}

export function mkTask(id: string, jobId: string, over: Partial<Task> = {}): Task {
  return {
    id,
    jobId,
    runId: "run-1",
    title: `Task ${id}`,
    description: "do the thing",
    status: "pending",
    dependsOn: [],
    createdBy: "coord",
    createdAt: T0,
    workspaceIndexes: [],
    artifacts: [],
    recoveryAttempts: 0,
    ...over,
  };
}

export function mkRun(id: string, jobId: string, over: Partial<Run> = {}): Run {
  return {
    id,
    jobId,
    instruction: "go",
    createdAt: T0,
    status: "active",
    tasks: [],
    dependsOn: [],
    order: 0,
    ...over,
  };
}

export function mkMessage(id: string, jobId: string, over: Partial<MailboxMessage> = {}): MailboxMessage {
  return {
    id,
    jobId,
    fromAgentId: "coord",
    body: "hello",
    sentAt: T0,
    readBy: [],
    ...over,
  };
}

export function mkActivity(id: string, jobId: string, taskId: string, over: Partial<TaskActivity> = {}): TaskActivity {
  return {
    id,
    jobId,
    taskId,
    kind: "log",
    agent: "coord",
    timestamp: T0,
    ...over,
  };
}

/** A throwaway store directory, removed by {@link dropTempStore}. */
export function makeTempStoreDir(prefix: string): string {
  return nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), `${prefix}-`));
}

export function dropTempStore(dir: string | undefined): void {
  if (!dir) return;
  try {
    nodeFs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}
