/**
 * A scheduled task that belongs to a Project does its work there.
 *
 * The 0.3.206 integration-5 probe read both of its cron run sessions back from
 * `session_index.get` with `projectId: "00000000-0000-0000-0000-000000000000"`
 * -- the Default Project -- although their owner agent's work sat in another
 * one (abnormality 3, unchanged from integration-4's abnormality 5).
 *
 * The cause is an absence, not a wrong value: a session's Project is the
 * `session_projects` row, an unfiled session reads as Default, and nothing ever
 * wrote a row for a cron run. The job's own Project was known all along -- a
 * cron job is a `scheduled_task` entity in the project graph, filed at creation
 * by the dashboard's cron page and by the cron tool -- and the run simply never
 * asked.
 *
 * These cases drive the real project store: a real Project, a real membership
 * link, and the reader that answers `session_index`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
const { registerProjectEntityPresenceCheck } = await import("../../projects/entity-presence.js");
const {
  DEFAULT_PROJECT_ID,
  createProject,
  ensureEntityLinked,
  getSessionProjectId,
  setSessionProjectId,
  setSystemAgentIds,
} = await import("../../projects/store.js");
const { fileCronRunSessionsInJobProject, resolveCronJobProjectId } = await import("./run-project.js");

const JOB_ID = "4ad9f60a-3f74-422f-800d-c18be31c77de";
/** The probe's own keys: the job's chat and the per-run session under it. */
const BASE_KEY = `agent:agent-test-1:cron:${JOB_ID}`;
const RUN_KEY = `${BASE_KEY}:run:80f3f3ee-d31e-43f4-87df-51b70e353501`;

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-cron-run-project-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
  // Every scheduled task in these cases exists; presence is the cron service's
  // answer in production and is not what is under test here.
  registerProjectEntityPresenceCheck("scheduled_task", () => true);
});

afterEach(() => {
  setSystemAgentIds([]);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function projectWithJob(name: string) {
  const project = createProject({ name });
  ensureEntityLinked("scheduled_task", JOB_ID, [project.id]);
  return project;
}

describe("filing a cron run's sessions in the job's Project", () => {
  it("files both the job's chat and the run session in the Project the job belongs to", () => {
    const project = projectWithJob("Mai development testing");

    // Before: the probe's exact reading on both keys.
    expect(getSessionProjectId(BASE_KEY)).toBe(DEFAULT_PROJECT_ID);
    expect(getSessionProjectId(RUN_KEY)).toBe(DEFAULT_PROJECT_ID);

    const filed = fileCronRunSessionsInJobProject({ jobId: JOB_ID, sessionKeys: [BASE_KEY, RUN_KEY] });

    expect(filed).toBe(project.id);
    expect(getSessionProjectId(BASE_KEY)).toBe(project.id);
    expect(getSessionProjectId(RUN_KEY)).toBe(project.id);
    expect(resolveCronJobProjectId(JOB_ID)).toBe(project.id);
  });

  it("leaves a job that belongs to no Project in the Default Project", () => {
    // The control, and the honest answer for a job created by a route that
    // files no membership -- a direct `cron.add` over the RPC.
    const filed = fileCronRunSessionsInJobProject({ jobId: JOB_ID, sessionKeys: [BASE_KEY, RUN_KEY] });

    expect(filed).toBeUndefined();
    expect(resolveCronJobProjectId(JOB_ID)).toBeUndefined();
    expect(getSessionProjectId(BASE_KEY)).toBe(DEFAULT_PROJECT_ID);
    expect(getSessionProjectId(RUN_KEY)).toBe(DEFAULT_PROJECT_ID);
  });

  it("does not undo a cron chat somebody moved by hand", () => {
    const job = projectWithJob("Scheduled work");
    const moved = createProject({ name: "Where the operator put it" });
    setSessionProjectId(BASE_KEY, moved.id);

    fileCronRunSessionsInJobProject({ jobId: JOB_ID, sessionKeys: [BASE_KEY, RUN_KEY] });

    // The deliberate choice stands; the fresh per-run session still follows the
    // job, because nobody has filed that one.
    expect(getSessionProjectId(BASE_KEY)).toBe(moved.id);
    expect(getSessionProjectId(RUN_KEY)).toBe(job.id);
  });

  it("writes nothing when the job's Project is the Default one", () => {
    // Writing the Default explicitly would turn "never filed" into "deliberately
    // filed there" and silence the stamp for ever, so it is left absent.
    ensureEntityLinked("scheduled_task", JOB_ID, [DEFAULT_PROJECT_ID]);

    const filed = fileCronRunSessionsInJobProject({ jobId: JOB_ID, sessionKeys: [BASE_KEY, RUN_KEY] });

    expect(filed).toBeUndefined();
    expect(getSessionProjectId(RUN_KEY)).toBe(DEFAULT_PROJECT_ID);
  });

  it("files each later run's own session too", () => {
    // Isolated runs mint a fresh per-run key every time, so following the job
    // has to happen on every run, not only the first.
    const project = projectWithJob("Scheduled work");
    const secondRunKey = `${BASE_KEY}:run:81ce4ee3-9dd9-4bcc-b9db-277014c27f67`;

    fileCronRunSessionsInJobProject({ jobId: JOB_ID, sessionKeys: [BASE_KEY, RUN_KEY] });
    fileCronRunSessionsInJobProject({ jobId: JOB_ID, sessionKeys: [BASE_KEY, secondRunKey] });

    expect(getSessionProjectId(RUN_KEY)).toBe(project.id);
    expect(getSessionProjectId(secondRunKey)).toBe(project.id);
  });
});
