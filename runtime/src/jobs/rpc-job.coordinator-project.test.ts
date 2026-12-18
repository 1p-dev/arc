/**
 * A coordinator the dashboard starts is filed under its job's project before its first turn.
 *
 * `job.run` and `job.runStart` hand the dashboard the coordinator's session key, and the dashboard sends the first
 * turn to it. Nothing filed that key, so the coordinator and the workers it spawned read as the Default Project and
 * paid from its pool even for a job in the G1 project. These cases drive the real handlers over the real project and
 * routing stores: the account that must serve the coordinator is named, and the one that must not.
 */
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createProjectPoolFixture,
  DEFAULT_POOL_ACCOUNT,
  LOCAL_POOL_ACCOUNT,
} from "../../test/helpers/project-pools.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { registerProjectEntityPresenceCheck } from "../projects/entity-presence.js";
import { ensureEntityLinked, hasSessionProjectAssignment } from "../projects/store.js";
import { registerJobRpcs } from "./rpc-job.js";
import { saveJob } from "./store/jobs.js";
import { insertRun, listRuns } from "./store/runs.js";
import { dropTempStore, makeTempStoreDir, mkJob } from "./store/store-test-support.js";

type Handler = (ctx: {
  params: Record<string, unknown>;
  respond: (ok: boolean, payload: Record<string, unknown>) => void;
}) => unknown;

const pools = createProjectPoolFixture();
let directory: string | undefined;
let handlers: Map<string, Handler>;

async function call(method: string, params: Record<string, unknown>) {
  const handler = handlers.get(method);
  if (!handler) {
    throw new Error(`${method} is not registered`);
  }
  let reply: { ok: boolean; payload: Record<string, unknown> } | undefined;
  await handler({
    params,
    respond: (ok, payload) => {
      reply = { ok, payload };
    },
  });
  if (!reply) {
    throw new Error(`${method} did not respond`);
  }
  return reply;
}

async function seedJob(jobId: string, projectId?: string): Promise<void> {
  await saveJob(mkJob(jobId));
  if (projectId) {
    ensureEntityLinked("job", jobId, [projectId]);
  }
}

async function seedPlannedRun(jobId: string, runId: string): Promise<void> {
  await insertRun({
    id: runId,
    jobId,
    instruction: "do it",
    createdAt: new Date().toISOString(),
    status: "planned",
    tasks: [],
    dependsOn: [],
    order: 0,
  } as never);
}

beforeEach(() => {
  directory = makeTempStoreDir("rpc-job-coordinator-project");
  // The orchestration store routes 1p.db beside itself under vitest, so the pools' 1p.db is pointed after it.
  setDbPathForTests(path.join(directory, "orchestration.db"));
  pools.setUp();
  registerProjectEntityPresenceCheck("job", () => true);
  handlers = new Map();
  registerJobRpcs({
    registerGatewayMethod: (name: string, handler: Handler) => handlers.set(name, handler),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    runtime: { subagent: { run: vi.fn(async () => ({ runId: "r-1" })) } },
  } as never);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  dropTempStore(directory);
  directory = undefined;
  pools.tearDown();
});

describe("job.run", () => {
  it("starts a G1-project job's coordinator on the Local pool", async () => {
    await seedJob("job-local", pools.pooledProjectId);
    const { ok, payload } = await call("job.run", { jobId: "job-local", task: "go" });
    const key = payload.sessionKey as string;
    expect(ok).toBe(true);
    expect(pools.accountsFor(key, "coord")).toContain(LOCAL_POOL_ACCOUNT);
    expect(pools.accountsFor(key, "coord")).not.toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("starts a Player One job's coordinator on Default", async () => {
    await seedJob("job-one-p", pools.playerOneProjectId);
    const { payload } = await call("job.run", { jobId: "job-one-p", task: "go" });
    expect(pools.accountsFor(payload.sessionKey as string, "coord")).toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("keeps a job in no project on Default and writes no row", async () => {
    await seedJob("job-none");
    const { ok, payload } = await call("job.run", { jobId: "job-none", task: "go" });
    expect(ok).toBe(true);
    expect(hasSessionProjectAssignment(payload.sessionKey as string)).toBe(false);
    expect(pools.accountsFor(payload.sessionKey as string, "coord")).toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("refuses the start, and records no run, when the project cannot be read", async () => {
    await seedJob("job-broken", pools.pooledProjectId);
    getPlayerOneDb().exec("DROP TABLE session_projects");

    const { ok, payload } = await call("job.run", { jobId: "job-broken", task: "go" });

    expect(ok).toBe(false);
    expect(payload.error).toBe("project_unavailable");
    expect(payload.message).toBe("Couldn't read this job's project, so it didn't start. Try again in a moment.");
    expect(await listRuns("job-broken")).toEqual([]);
  });
});

describe("job.runStart", () => {
  it("starts a G1-project job's run on the Local pool", async () => {
    await seedJob("job-local", pools.pooledProjectId);
    await seedPlannedRun("job-local", "run-1");
    const { ok, payload } = await call("job.runStart", { jobId: "job-local", runId: "run-1" });
    expect(ok).toBe(true);
    expect(pools.accountsFor(payload.sessionKey as string, "coord")).toContain(LOCAL_POOL_ACCOUNT);
    expect(pools.accountsFor(payload.sessionKey as string, "coord")).not.toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("starts a Player One job's run on Default", async () => {
    await seedJob("job-one-p", pools.playerOneProjectId);
    await seedPlannedRun("job-one-p", "run-1");
    const { payload } = await call("job.runStart", { jobId: "job-one-p", runId: "run-1" });
    expect(pools.accountsFor(payload.sessionKey as string, "coord")).toContain(DEFAULT_POOL_ACCOUNT);
  });

  it("refuses the start in plain words when the project cannot be read", async () => {
    await seedJob("job-broken", pools.pooledProjectId);
    await seedPlannedRun("job-broken", "run-1");
    getPlayerOneDb().exec("DROP TABLE session_projects");

    const { ok, payload } = await call("job.runStart", { jobId: "job-broken", runId: "run-1" });

    expect(ok).toBe(false);
    expect(payload.error).toBe("project_unavailable");
    expect(payload.message).toBe("Couldn't read this job's project, so it didn't start. Try again in a moment.");
  });

  it("keeps a job in no project on Default", async () => {
    await seedJob("job-none");
    await seedPlannedRun("job-none", "run-1");
    const { payload } = await call("job.runStart", { jobId: "job-none", runId: "run-1" });
    expect(hasSessionProjectAssignment(payload.sessionKey as string)).toBe(false);
    expect(pools.accountsFor(payload.sessionKey as string, "coord")).toContain(DEFAULT_POOL_ACCOUNT);
  });
});
