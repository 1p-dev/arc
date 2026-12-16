/**
 * A coordinator the orchestrator starts on resume, with none yet, is filed under its job's project first.
 *
 * With no coordinator session the resume spawns one on a key made here, and its first turn paid from the Default
 * Project's pool whatever project the job belonged to. Real project and routing stores; the job store, the guards and
 * the dispatch are doubles, because they are not what is under test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createProjectPoolFixture,
  DEFAULT_POOL_ACCOUNT,
  LOCAL_POOL_ACCOUNT,
} from "../../../test/helpers/project-pools.js";
import type { TaggedLogger } from "../../logging/tagged-log.js";
import type { Job } from "../../orchestration/types.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { registerProjectEntityPresenceCheck } from "../../projects/entity-presence.js";
import { ensureEntityLinked, hasSessionProjectAssignment } from "../../projects/store.js";

const store = new Map<string, Job>();

vi.mock("../store/jobs.js", () => ({
  getJob: async (id: string) => {
    const job = store.get(id);
    return job ? structuredClone(job) : null;
  },
  saveJob: async (job: Job) => {
    store.set(job.id, structuredClone(job));
  },
}));
vi.mock("../store/runs.js", () => ({
  listRuns: async () => [{ id: "run-1", jobId: "j", status: "planned", createdAt: "2026-12-16T10:00:00.000Z" }],
}));
vi.mock("../store/tasks.js", () => ({ listTasks: async () => [] }));
vi.mock("../model/coordination-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model/coordination-context.js")>()),
  ensureJobWorkspace: async () => ({ provider: "local", uri: "file:///tmp" }),
}));
vi.mock("../model/prompt.js", () => ({ buildJobResumePrompt: async () => "resume" }));
vi.mock("./resource-governor.js", () => ({ governorCheck: async () => null }));
vi.mock("./provider-capacity.js", () => ({
  providerCapacityHold: async () => null,
  chainCapacityHold: async () => null,
}));
vi.mock("./task-recovery.js", () => ({ parkResumeWithNoRunnableRun: vi.fn() }));
vi.mock("./live-work.js", () => ({ detectLiveWork: () => ({ live: false }) }));
vi.mock("./attention.js", () => ({
  alertOperator: vi.fn(async () => {}),
  bubbleAttentionToCaller: vi.fn(async () => true),
  clearCompletedResumeAttention: vi.fn(async () => {}),
  syncJobSnapshot: (target: Job, source: Job) => Object.assign(target, structuredClone(source)),
}));

const { resumeJob } = await import("./resume.js");

const logged = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const log = logged as unknown as TaggedLogger;
const pools = createProjectPoolFixture();

function job(id: string): Job {
  return {
    id,
    title: "Nightly digest",
    status: "active",
    createdAt: "2026-12-16T10:00:00.000Z",
    updatedAt: "2026-12-16T10:00:00.000Z",
    team: { coordinator: { agentId: "coord" }, config: {} },
    orchestrator: { needsResume: true, needsResumeReason: "worker ended", resumeAttempts: 0 },
  } as unknown as Job;
}

function seed(id: string, projectId?: string): Job {
  const seeded = job(id);
  store.set(id, seeded);
  if (projectId) {
    ensureEntityLinked("job", id, [projectId]);
  }
  return seeded;
}

beforeEach(() => {
  pools.setUp();
  registerProjectEntityPresenceCheck("job", () => true);
  store.clear();
  for (const fn of Object.values(logged)) {
    fn.mockClear();
  }
});
afterEach(() => pools.tearDown());

describe("resume with no coordinator yet", () => {
  it("starts a G1-project job's coordinator on the Local pool, filed before the first turn", async () => {
    const subagentRun = vi.fn(async (params: { sessionKey: string }) => {
      // The first turn: the chat must already pay from the Local pool.
      expect(pools.accountsFor(params.sessionKey, "coord")).toEqual([LOCAL_POOL_ACCOUNT]);
      return { runId: "r" };
    });
    expect(await resumeJob(seed("job-local", pools.pooledProjectId), subagentRun, log)).toBe(true);
    expect(subagentRun).toHaveBeenCalledTimes(1);
    const key = subagentRun.mock.calls[0]![0].sessionKey;
    expect(pools.accountsFor(key, "coord")).toContain(LOCAL_POOL_ACCOUNT);
    expect(pools.accountsFor(key, "coord")).not.toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("starts a Player One job's coordinator on Default", async () => {
    const subagentRun = vi.fn(async () => ({ runId: "r" }));
    await resumeJob(seed("job-one-p", pools.playerOneProjectId), subagentRun, log);
    const key = (subagentRun.mock.calls[0] as unknown as [{ sessionKey: string }])[0].sessionKey;
    expect(pools.accountsFor(key, "coord")).toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("keeps a job in no project on Default and writes no row", async () => {
    const subagentRun = vi.fn(async () => ({ runId: "r" }));
    await resumeJob(seed("job-none"), subagentRun, log);
    const key = (subagentRun.mock.calls[0] as unknown as [{ sessionKey: string }])[0].sessionKey;
    expect(hasSessionProjectAssignment(key)).toBe(false);
    expect(pools.accountsFor(key, "coord")).toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("holds the resume, claiming nothing and sending nothing, when the project cannot be read", async () => {
    const subagentRun = vi.fn(async () => ({ runId: "r" }));
    const seeded = seed("job-broken", pools.pooledProjectId);
    getPlayerOneDb().exec("DROP TABLE session_projects");

    expect(await resumeJob(seeded, subagentRun, log)).toBe(false);

    expect(subagentRun).not.toHaveBeenCalled();
    expect(store.get("job-broken")?.orchestrator?.resumeAttempts).toBe(0);
    expect(logged.warn).toHaveBeenCalledWith(
      expect.objectContaining({ evt: "resume-project-unavailable" }),
      expect.any(String),
    );
  });
});
