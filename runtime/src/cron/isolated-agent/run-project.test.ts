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

const { resolveAgentProjectScope } = await import("../../agents/agent-project-scope.js");
const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
const { registerProjectEntityPresenceCheck } = await import("../../projects/entity-presence.js");
const {
  DEFAULT_PROJECT_ID,
  createProject,
  ensureEntityLinked,
  getSessionProjectId,
  hasSessionProjectAssignment,
  setSessionProjectId,
  setSystemAgentIds,
} = await import("../../projects/store.js");
const {
  fileCronRunSessionsInJobProject,
  fileHookSessionInProject,
  isHookIngressSessionKeyForAgent,
  resolveCronJobProjectId,
  resolveHookSessionProjectId,
} = await import("./run-project.js");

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
  registerProjectEntityPresenceCheck("agent", () => true);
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

describe("filing a hook session in its Project (T-1211 / T-f1a4b0e66833)", () => {
  const HOOK_KEY = "agent:local-lead:hook:ingress";
  const GMAIL_KEY = "agent:local-lead:hook:gmail:msg-1";
  const AGENT_HOOK_KEY = "agent:local-lead:hook:550e8400-e29b-41d4-a716-446655440000";

  it("files a single-Project agent's hook session in its Project so approved relay targets there are reachable", () => {
    const localOne = createProject({ name: "Example Org" });
    ensureEntityLinked("agent", "local-lead", [localOne.id]);
    ensureEntityLinked("agent", "local-lead-platform", [localOne.id]);
    const cfg = {
      agents: { list: [{ id: "local-lead" }, { id: "local-lead-platform" }] },
    } as never;

    // Before filing: unfiled hook session reads as Default Project, where local-lead-platform is unavailable.
    expect(getSessionProjectId(HOOK_KEY)).toBe(DEFAULT_PROJECT_ID);
    const scopeBefore = resolveAgentProjectScope({
      cfg,
      requesterSessionKey: HOOK_KEY,
      requesterAgentId: "local-lead",
    });
    expect(scopeBefore.projectId).toBe(DEFAULT_PROJECT_ID);
    expect(scopeBefore.agentIds.has("local-lead-platform")).toBe(false);

    // Filing puts the hook ingress session (and gmail / /hooks/agent ingress keys) into Example Org.
    expect(fileHookSessionInProject({ agentId: "local-lead", sessionKey: HOOK_KEY })).toBe(localOne.id);
    expect(fileHookSessionInProject({ agentId: "local-lead", sessionKey: GMAIL_KEY })).toBe(localOne.id);
    expect(fileHookSessionInProject({ agentId: "local-lead", sessionKey: AGENT_HOOK_KEY })).toBe(localOne.id);

    expect(getSessionProjectId(HOOK_KEY)).toBe(localOne.id);
    expect(getSessionProjectId(GMAIL_KEY)).toBe(localOne.id);
    expect(getSessionProjectId(AGENT_HOOK_KEY)).toBe(localOne.id);

    const scopeAfter = resolveAgentProjectScope({
      cfg,
      requesterSessionKey: HOOK_KEY,
      requesterAgentId: "local-lead",
    });
    expect(scopeAfter.projectId).toBe(localOne.id);
    expect(scopeAfter.agentIds.has("local-lead-platform")).toBe(true);
  });

  it("does not guess for a multi-Project agent unless an explicit Project is configured and permitted", () => {
    const localOne = createProject({ name: "Example Org" });
    const localTwo = createProject({ name: "Local Two" });
    const forbidden = createProject({ name: "Other Team" });
    ensureEntityLinked("agent", "multi-lead", [localOne.id, localTwo.id]);

    const key = "agent:multi-lead:hook:ingress";
    expect(resolveHookSessionProjectId({ agentId: "multi-lead" })).toBeUndefined();
    expect(fileHookSessionInProject({ agentId: "multi-lead", sessionKey: key })).toBeUndefined();
    expect(hasSessionProjectAssignment(key)).toBe(false);
    expect(getSessionProjectId(key)).toBe(DEFAULT_PROJECT_ID);

    // Explicit Project the agent does NOT belong to fails closed (never files there).
    expect(
      fileHookSessionInProject({ agentId: "multi-lead", sessionKey: key, explicitProjectId: forbidden.id }),
    ).toBeUndefined();
    expect(hasSessionProjectAssignment(key)).toBe(false);

    // Explicit Project the agent DOES belong to files the hook session there.
    expect(fileHookSessionInProject({ agentId: "multi-lead", sessionKey: key, explicitProjectId: localTwo.id })).toBe(
      localTwo.id,
    );
    expect(getSessionProjectId(key)).toBe(localTwo.id);
  });

  it("fails closed when explicitProjectId names a Project a single-Project agent does not belong to", () => {
    const localOne = createProject({ name: "Example Org" });
    const other = createProject({ name: "Other" });
    ensureEntityLinked("agent", "local-lead", [localOne.id]);

    expect(
      fileHookSessionInProject({
        agentId: "local-lead",
        sessionKey: HOOK_KEY,
        explicitProjectId: other.id,
      }),
    ).toBeUndefined();
    expect(hasSessionProjectAssignment(HOOK_KEY)).toBe(false);
    expect(getSessionProjectId(HOOK_KEY)).toBe(DEFAULT_PROJECT_ID);

    // Explicit DEFAULT_PROJECT_ID writes nothing (never falls back to another Project or writes Default explicitly).
    expect(
      fileHookSessionInProject({
        agentId: "local-lead",
        sessionKey: HOOK_KEY,
        explicitProjectId: DEFAULT_PROJECT_ID,
      }),
    ).toBeUndefined();
    expect(hasSessionProjectAssignment(HOOK_KEY)).toBe(false);
  });

  it("preserves a manual project_sessions move (including an explicit move to Default Project)", () => {
    const localOne = createProject({ name: "Example Org" });
    const moved = createProject({ name: "Manual Override" });
    ensureEntityLinked("agent", "local-lead", [localOne.id]);

    setSessionProjectId(HOOK_KEY, moved.id);
    expect(fileHookSessionInProject({ agentId: "local-lead", sessionKey: HOOK_KEY })).toBeUndefined();
    expect(getSessionProjectId(HOOK_KEY)).toBe(moved.id);

    const defaultMovedKey = "agent:local-lead:hook:pinned-default";
    setSessionProjectId(defaultMovedKey, DEFAULT_PROJECT_ID);
    expect(fileHookSessionInProject({ agentId: "local-lead", sessionKey: defaultMovedKey })).toBeUndefined();
    expect(getSessionProjectId(defaultMovedKey)).toBe(DEFAULT_PROJECT_ID);
  });

  it("never stamps non-hook chats or another agent's session key", () => {
    const localOne = createProject({ name: "Example Org" });
    ensureEntityLinked("agent", "local-lead", [localOne.id]);

    for (const nonHookKey of [
      "agent:local-lead:main",
      "agent:local-lead:subagent:abc",
      "agent:local-lead:acp:abc",
      "agent:other-agent:hook:ingress",
    ]) {
      expect(isHookIngressSessionKeyForAgent(nonHookKey, "local-lead")).toBe(false);
      expect(fileHookSessionInProject({ agentId: "local-lead", sessionKey: nonHookKey })).toBeUndefined();
      expect(hasSessionProjectAssignment(nonHookKey)).toBe(false);
    }
  });
});
