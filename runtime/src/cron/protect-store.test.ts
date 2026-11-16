/**
 * The scheduler's store is the gateway's (cron/protect-store.ts and the
 * protected list in infra/agent-protected-path.ts): a job's `writtenBy`,
 * `payload.origin` and `createdBy` say who wrote it and whose turn it acts as,
 * so an agent's file tools may neither read nor change it, and an agent changes
 * a job through the cron tool only. The heal skill reads jobs and runs the same
 * way (`heal-scan-evidence`).
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The cron tool's update reads the config for a model pin; this store has none.
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => ({}),
}));

const { createCronTool } = await import("../agents/tools/cron-tool.js");
const { AgentProtectedPathError, createAgentProtectedPathPolicy } = await import("../infra/agent-protected-path.js");
const { __testing, protectCronStoreFromAgentFileTools } = await import("./protect-store.js");
const { appendCronRunLog, readCronRunLogEntriesPage, resolveCronRunLogPath } = await import("./run-log.js");
const { CronService } = await import("./service.js");
const { createNoopLogger } = await import("./service.test-harness.js");

type ListedJob = { id: string; agentId?: string; payload: Record<string, unknown>; delivery?: unknown };

let root = "";
let stateDir = "";
let workspaceDir = "";
let cronDir = "";
let storePath = "";
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-cron-protect-"));
  stateDir = path.join(root, "state");
  workspaceDir = path.join(stateDir, "workspace");
  cronDir = path.join(stateDir, "cron");
  storePath = path.join(cronDir, "jobs.json");
  await fs.mkdir(workspaceDir, { recursive: true });
  env = { HOME: path.join(root, "home"), PLAYER_ONE_STATE_DIR: stateDir, PLAYER_ONE_TEST_FAST: "1" };
});

afterEach(async () => {
  __testing.release();
  await fs.rm(root, { recursive: true, force: true });
});

function agentPolicy() {
  return createAgentProtectedPathPolicy({ capabilityRoots: [workspaceDir], env, homedir: () => env.HOME! });
}

describe("an agent's file tools and the scheduler's store", () => {
  it("refuses every operation on the store, its backup, its run logs and its watch state, and the folder whole", async () => {
    const store = JSON.stringify({ version: 1, jobs: [] });
    const runLog = path.join(cronDir, "runs", "nightly.jsonl");
    await fs.mkdir(path.dirname(runLog), { recursive: true });
    await Promise.all([fs.writeFile(storePath, store), fs.writeFile(runLog, "{}\n")]);
    const policy = agentPolicy();

    for (const target of [storePath, `${storePath}.bak`, runLog, path.join(cronDir, "watch-state.json")]) {
      for (const operation of ["read", "write", "edit", "copy", "move", "delete"] as const) {
        await expect(policy.assertPath({ path: target, operation }), `${operation} ${target}`).rejects.toBeInstanceOf(
          AgentProtectedPathError,
        );
      }
    }
    // Spelled from the workspace, as a relative path, and through a link in the workspace.
    await expect(
      policy.writeFile({ path: "../cron/./jobs.json", cwd: workspaceDir, operation: "write", data: "{}" }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
    const link = path.join(workspaceDir, "jobs-link.json");
    await fs.symlink(storePath, link);
    await expect(policy.writeFile({ path: link, operation: "write", data: "{}" })).rejects.toBeInstanceOf(
      AgentProtectedPathError,
    );
    await expect(policy.readFile({ path: link, operation: "read" })).rejects.toBeInstanceOf(AgentProtectedPathError);
    for (const operation of ["move", "delete"] as const) {
      await expect(policy.assertFolderHoldsNoProtectedPath({ path: cronDir, operation })).rejects.toBeInstanceOf(
        AgentProtectedPathError,
      );
    }
    await expect(policy.remove({ path: storePath, operation: "delete" })).rejects.toBeInstanceOf(
      AgentProtectedPathError,
    );
    const planted = path.join(workspaceDir, "jobs.json");
    await fs.writeFile(planted, store);
    await expect(policy.copyFile({ sourcePath: planted, destinationPath: storePath })).rejects.toBeInstanceOf(
      AgentProtectedPathError,
    );
    await expect(fs.readFile(storePath, "utf8")).resolves.toBe(store);
  });

  it("leaves the cron tool listing and changing jobs, and reading their runs, from the store the file tools cannot read", async () => {
    const cron = new CronService({
      storePath,
      cronEnabled: false,
      log: createNoopLogger(),
      enqueueSystemEvent: vi.fn(),
      requestSentryNow: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const, summary: "done" })),
    });
    await cron.start();
    try {
      const job = await cron.add({
        name: "Nightly backup",
        enabled: true,
        agentId: "main",
        schedule: { kind: "every", everyMs: 3_600_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "run the backup", lightContext: true },
        delivery: { mode: "none" },
      });
      const runLogPath = resolveCronRunLogPath({ storePath, jobId: job.id });
      await appendCronRunLog(runLogPath, {
        ts: 1,
        jobId: job.id,
        action: "finished",
        status: "ok",
        sessionKey: `agent:main:cron:${job.id}`,
      });
      // The tool's own gateway calls, answered by the scheduler as the gateway answers them.
      const tool = createCronTool(undefined, {
        callGatewayTool: (async (method: string, _opts: unknown, params: Record<string, unknown>) => {
          switch (method) {
            case "cron.list":
              return await cron.listPage(params as never);
            case "cron.update":
              return await cron.update(params.id as string, params.patch as never);
            case "cron.runs":
              return await readCronRunLogEntriesPage(runLogPath, { limit: params.limit as number });
            default:
              throw new Error(`unexpected ${method}`);
          }
        }) as never,
      });

      // What the heal skill reads of a job: its agent, its bootstrap and its delivery.
      const listed = (await tool.execute("list", { action: "list", includeDisabled: true })).details as {
        jobs: ListedJob[];
      };
      expect(listed.jobs).toEqual([
        expect.objectContaining({
          id: job.id,
          agentId: "main",
          payload: expect.objectContaining({ lightContext: true }),
          delivery: expect.objectContaining({ mode: "none" }),
        }),
      ]);
      const runs = (await tool.execute("runs", { action: "runs", jobId: job.id, limit: 1 })).details as {
        entries: Array<{ sessionKey?: string }>;
      };
      expect(runs.entries).toEqual([expect.objectContaining({ sessionKey: `agent:main:cron:${job.id}` })]);

      await tool.execute("update", {
        action: "update",
        jobId: job.id,
        patch: { payload: { kind: "agentTurn", message: "run the backup at noon" } },
      });
      const stored = JSON.parse(await fs.readFile(storePath, "utf8")) as { jobs: ListedJob[] };
      expect(stored.jobs[0]?.payload).toMatchObject({ message: "run the backup at noon" });

      const policy = agentPolicy();
      await expect(policy.readFile({ path: storePath, operation: "read" })).rejects.toBeInstanceOf(
        AgentProtectedPathError,
      );
      await expect(policy.readFile({ path: runLogPath, operation: "read" })).rejects.toBeInstanceOf(
        AgentProtectedPathError,
      );
    } finally {
      cron.stop();
    }
  });

  it("protects a cron.store the operator moved, its backup and run logs, and every place it was", async () => {
    const moved = path.join(root, "elsewhere", "tasks.json");
    protectCronStoreFromAgentFileTools(moved);
    const policy = agentPolicy();
    for (const target of [moved, `${moved}.bak`, path.join(root, "elsewhere", "runs", "nightly.jsonl")]) {
      await expect(
        policy.writeFile({ path: target, operation: "write", data: "{}", mkdir: true }),
      ).rejects.toBeInstanceOf(AgentProtectedPathError);
    }
    // The folder's other files are not the scheduler's.
    await expect(
      policy.writeFile({ path: path.join(root, "elsewhere", "notes.txt"), operation: "write", data: "x", mkdir: true }),
    ).resolves.toBeUndefined();

    // A reload that moves the store again keeps the old place: the operator may move it back, and an agent
    // must not have planted jobs there in between.
    const again = path.join(root, "again", "jobs.json");
    protectCronStoreFromAgentFileTools(again);
    for (const target of [moved, again]) {
      await expect(
        policy.writeFile({ path: target, operation: "write", data: "{}", mkdir: true }),
      ).rejects.toBeInstanceOf(AgentProtectedPathError);
    }
  });
});
