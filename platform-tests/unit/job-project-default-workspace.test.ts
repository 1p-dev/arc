import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { createProject, setProjectLink, setSessionProjectId } from "player-one/plugin-sdk/projects";
import { createProvisionedProject } from "../../runtime/src/projects/setup.js";
import { listJobs } from "../../runtime/src/jobs/store/jobs.js";
import { listRuns } from "../../runtime/src/jobs/store/runs.js";
import {
  createJobCreateTool,
  resolveJobCreatedBySession,
} from "../../runtime/src/agents/tools/jobs/job-create.js";
import { workspaceCreate } from "../../runtime/src/workspaces/manager.js";

let directory: string;
let previousWorkspaceBase: string | undefined;

// A job takes the Project of the chat that created it, so a test that wants a
// job in a given Project puts its caller session there first (#629). There is
// no `project_id` to pass, and passing one no longer moves the job.
function callerIn(projectId: string, sessionKey: string): string {
  setSessionProjectId(sessionKey, projectId);
  return sessionKey;
}

function textBody(result: Awaited<ReturnType<ReturnType<typeof createJobCreateTool>["execute"]>>) {
  const text = result.content.find((item) => item.type === "text")?.text;
  return JSON.parse(String(text)) as Record<string, any>;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "job-project-workspace-"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closePlayerOneDb();
  closeDb();
  setPlayerOneDbPathForTests(null);
  setDbPathForTests(null);
  if (previousWorkspaceBase === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
  rmSync(directory, { recursive: true, force: true });
});

describe("job completion origin", () => {
  it("returns a team-chat job to the session that asked for it", () => {
    const caller = "agent:main:subagent:a2a-thread";

    expect(
      resolveJobCreatedBySession(caller, {
        direction: "incoming",
        fromSessionKey: "agent:origin:aa:operator-chat",
        toSessionKey: caller,
      }),
    ).toBe("agent:origin:aa:operator-chat");
    expect(resolveJobCreatedBySession(caller, undefined)).toBe(caller);
  });

  it("reads where the job's questions go as the job is created, after the tool was built", async () => {
    const setup = await createProvisionedProject({ name: "Late origin" });
    const callerSessionKey = callerIn(setup.project.id, "agent:main:aa:late-origin");
    let answersTo = "agent:origin:aa:first-chat";
    const tool = createJobCreateTool("main", callerSessionKey, 2, () => answersTo);
    answersTo = callerSessionKey;
    await tool.execute("tool", {
      title: "Late origin job",
      description: "Check where the questions go.",
      autoRun: false,
    });
    expect((await listJobs())[0]?.createdBySession).toBe(callerSessionKey);
  });
});

describe("job Project default Workspace", () => {
  it("creates the run and starts its coordinator in one tool call", async () => {
    const setup = await createProvisionedProject({ name: "Atomic start" });
    const callerSessionKey = callerIn(setup.project.id, "agent:main:aa:atomic-job");
    const startCoordinator = vi.fn(async (params: { sessionKey?: string }) => ({
      runId: "coordinator-runtime-run",
      childSessionKey: params.sessionKey!,
    }));

    const result = await createJobCreateTool(
      "main",
      callerSessionKey,
      2,
      callerSessionKey,
      startCoordinator,
    ).execute("tool-atomic", {
      title: "Prepare launch",
      description: "Prepare and verify the launch.",
    });

    expect(startCoordinator).toHaveBeenCalledOnce();
    expect(startCoordinator).toHaveBeenCalledWith(expect.objectContaining({
      requesterSessionKey: callerSessionKey,
      agentId: "coordinator",
      sessionKey: expect.stringMatching(/^agent:coordinator:subagent:job-/),
      task: expect.stringContaining("Instruction: Prepare and verify the launch."),
      label: "Prepare launch",
      cleanup: "keep",
      expectsCompletionMessage: false,
      suppressCompletionAnnounce: true,
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: callerSessionKey,
        sourceTool: "job_create",
      },
    }));
    expect((result as any).details).toMatchObject({
      status: "accepted",
      coordinatorRunId: "coordinator-runtime-run",
      coordinatorSessionKey: expect.stringMatching(/^agent:coordinator:subagent:job-/),
      coordinationSessionKey: expect.stringMatching(/^agent:coordinator:subagent:job-/),
      sessionKey: expect.stringMatching(/^agent:coordinator:subagent:job-/),
    });
    expect(result.content.map((item) => item.text).join("\n")).not.toContain("Next step");
    expect((await listJobs())[0].runs).toEqual([(result as any).details.runId]);
  });

  it("reports coordinator launch failure and marks the persisted run failed", async () => {
    const setup = await createProvisionedProject({ name: "Failed start" });
    const startCoordinator = vi.fn(async () => {
      throw new Error("coordinator unavailable");
    });

    const result = await createJobCreateTool(
      "main",
      callerIn(setup.project.id, "agent:main:aa:failed-start-job"),
      2,
      "agent:main:aa:failed-start-job",
      startCoordinator,
    ).execute("tool-failed", {
      title: "Cannot launch",
      description: "This coordinator launch will fail.",
    });

    expect((result as any).details).toMatchObject({
      status: "error",
      error: "coordinator_start_failed",
    });
    expect(result.content.map((item) => item.text).join("\n")).toContain("coordinator unavailable");
    expect((await listRuns((await listJobs())[0].id))[0]).toMatchObject({
      status: "failed",
      summary: expect.stringContaining("coordinator unavailable"),
    });
  });

  it("uses the resolved Project default when no Workspace is supplied", async () => {
    const setup = await createProvisionedProject({ name: "Delivery" });
    const result = await createJobCreateTool("main", callerIn(setup.project.id, "agent:main:aa:new-job")).execute("tool", {
      title: "Prepare launch notes",
      description: "Prepare the launch notes.",
      autoRun: false,
    });
    const job = textBody(result);

    expect(job.workspaces[0]).toMatchObject({
      provider: "local",
      uri: setup.defaultWorkspace.localPath,
      workspaceId: setup.defaultWorkspace.id,
    });
    expect(job.workspaces[0].path).toContain("jobs/");
  });

  it("preserves an explicit Workspace instead of consulting the Project default", async () => {
    const setup = await createProvisionedProject({ name: "Explicit" });
    const explicit = await workspaceCreate({
      name: "Chosen files",
      localPath: join(directory, "chosen-files"),
      projectIds: [setup.project.id],
    });
    setProjectLink({
      projectId: setup.project.id,
      entityType: "workspace",
      entityId: explicit.id,
      access: "manage",
    });
    const result = await createJobCreateTool("main", callerIn(setup.project.id, "agent:main:aa:explicit-job")).execute("tool", {
      title: "Use chosen files",
      description: "Use the explicitly selected Workspace.",
      workspaces: [{ provider: "local", uri: explicit.localPath }],
      autoRun: false,
    });
    const job = textBody(result);

    expect(job.workspaces[0]).toMatchObject({
      uri: explicit.localPath,
      workspaceId: explicit.id,
    });
  });

  it("rejects a caller-owned Workspace that the job team cannot write", async () => {
    const setup = await createProvisionedProject({ name: "Private files" });
    const owned = await workspaceCreate({
      name: "Main agent files",
      localPath: join(directory, "main-agent-files"),
      agentId: "main",
      projectLinkMode: "owner-managed",
    });

    const result = await createJobCreateTool("main", callerIn(setup.project.id, "agent:main:aa:private-workspace-job")).execute(
      "tool",
      {
        title: "Do not strand the coordinator",
        description: "The coordinator must be able to write before the job is created.",
        workspaces: [{ provider: "local", uri: owned.localPath }],
        autoRun: false,
      },
    );

    expect(textBody(result)).toMatchObject({
      error: "job_workspace_agent_manage_access_required",
      cause: expect.stringContaining("workspace_owned_by_another_agent"),
      agentId: "coordinator",
      workspaceId: owned.id,
      projectId: setup.project.id,
      requiredAccess: "manage",
    });
    expect(existsSync(join(owned.localPath, "jobs"))).toBe(false);
    expect(await listJobs()).toEqual([]);
  });

  it("rejects a registered explicit Workspace without Project manage access", async () => {
    const setup = await createProvisionedProject({ name: "No write access" });
    const explicit = await workspaceCreate({
      name: "Read-only files",
      localPath: join(directory, "read-only-files"),
      projectIds: [setup.project.id],
    });

    const result = await createJobCreateTool("main", callerIn(setup.project.id, "agent:main:aa:read-only-job")).execute(
      "tool",
      {
        title: "Do not write here",
        description: "The explicit Workspace is use-only.",
        workspaces: [{ provider: "local", uri: explicit.localPath }],
        autoRun: false,
      },
    );

    expect(textBody(result)).toMatchObject({
      error: "workspace_manage_access_required",
      workspaceId: explicit.id,
    });
    expect(await listJobs()).toEqual([]);
  });

  it("rejects an unregistered explicit local path before creating files", async () => {
    const setup = await createProvisionedProject({ name: "Registered files only" });
    const unregisteredPath = join(directory, "not-a-workspace");

    const result = await createJobCreateTool(
      "main",
      callerIn(setup.project.id, "agent:main:aa:unregistered-job"),
    ).execute("tool", {
      title: "Do not create here",
      description: "The local path is not a registered Workspace.",
      workspaces: [{ provider: "local", uri: unregisteredPath }],
      autoRun: false,
    });

    expect(textBody(result)).toMatchObject({ error: "workspace_not_registered" });
    expect(existsSync(unregisteredPath)).toBe(false);
    expect(await listJobs()).toEqual([]);
  });

  it("rejects a registered explicit Workspace connected only to another Project", async () => {
    const setup = await createProvisionedProject({ name: "Destination" });
    const other = await createProvisionedProject({ name: "Other" });
    const explicit = await workspaceCreate({
      name: "Other Project files",
      localPath: join(directory, "other-project-files"),
      projectIds: [other.project.id],
    });
    setProjectLink({
      projectId: other.project.id,
      entityType: "workspace",
      entityId: explicit.id,
      access: "manage",
    });

    const result = await createJobCreateTool("main", callerIn(setup.project.id, "agent:main:aa:cross-project-job")).execute(
      "tool",
      {
        title: "Do not cross Projects",
        description: "The explicit Workspace belongs to another Project.",
        workspaces: [{ provider: "local", uri: explicit.localPath }],
        autoRun: false,
      },
    );

    expect(textBody(result)).toMatchObject({
      error: "workspace_in_another_project",
      workspaceId: explicit.id,
    });
    expect(await listJobs()).toEqual([]);
  });

  // D2. `workspaces: [{ workspaceId }]` satisfies no schema -- WorkspaceRefInput
  // requires provider and uri -- but nothing validated the tool's parameters
  // against it, and every branch below keys on `provider === "local"`, so the
  // entry fell through to `workspaces.push(item)` and was stored verbatim. The
  // job read as created and the invalidity surfaced minutes later as poll
  // errors, a failed before_prompt_build hook and flowdown_compile_context_stale.
  it("refuses a Workspace given as a bare workspaceId, and writes nothing", async () => {
    const setup = await createProvisionedProject({ name: "Bare id" });
    const explicit = await workspaceCreate({
      name: "Chosen files",
      localPath: join(directory, "bare-id-files"),
      projectIds: [setup.project.id],
    });
    setProjectLink({
      projectId: setup.project.id,
      entityType: "workspace",
      entityId: explicit.id,
      access: "manage",
    });
    const callerSessionKey = callerIn(setup.project.id, "agent:main:aa:bare-id-job");

    const refused = await createJobCreateTool("main", callerSessionKey).execute("tool", {
      title: "Compile with a bare id",
      description: "The Workspace was declared by id alone.",
      workspaces: [{ workspaceId: explicit.id }],
      autoRun: false,
    });

    expect(textBody(refused)).toMatchObject({
      error: "workspace_ref_invalid",
      problems: [{ index: 0, message: expect.stringContaining("workspaceId") }],
    });
    expect(textBody(refused).message).toContain("No job was created.");
    expect(await listJobs()).toEqual([]);
    expect(existsSync(join(explicit.localPath, "jobs"))).toBe(false);

    // The control on the SAME fixture: the corrected shape does create, so the
    // empty store above is a refusal and not an inert fixture.
    const accepted = await createJobCreateTool("main", callerSessionKey).execute("tool", {
      title: "Compile with a real reference",
      description: "The Workspace was declared by provider and uri.",
      workspaces: [{ provider: "local", uri: explicit.localPath }],
      autoRun: false,
    });

    expect(textBody(accepted)).toMatchObject({ workspaces: [{ workspaceId: explicit.id }] });
    expect(await listJobs()).toHaveLength(1);
  });

  it("refuses a non-local Workspace with no uri", async () => {
    const setup = await createProvisionedProject({ name: "No uri" });
    const result = await createJobCreateTool(
      "main",
      callerIn(setup.project.id, "agent:main:aa:no-uri-job"),
    ).execute("tool", {
      title: "Cannot resolve this",
      description: "The provider was named without a uri.",
      workspaces: [{ provider: "gdrive" }],
      autoRun: false,
    });

    expect(textBody(result)).toMatchObject({ error: "workspace_ref_invalid" });
    expect(textBody(result).message).toContain("gdrive");
    expect(await listJobs()).toEqual([]);
  });

  // The one shape where an empty uri is meaningful: the platform's own way of
  // saying "use the Project's default Workspace". The refusal must not take it.
  it("still accepts a local Workspace with an empty uri", async () => {
    const setup = await createProvisionedProject({ name: "Empty uri" });
    const result = await createJobCreateTool(
      "main",
      callerIn(setup.project.id, "agent:main:aa:empty-uri-job"),
    ).execute("tool", {
      title: "Use the Project default",
      description: "An empty local uri means the Project default Workspace.",
      workspaces: [{ provider: "local", uri: "" }],
      autoRun: false,
    });

    expect(textBody(result)).toMatchObject({
      workspaces: [{ provider: "local", workspaceId: setup.defaultWorkspace.id }],
    });
  });

  it("fails closed before creating a job when the Project default is missing", async () => {
    const project = createProject({ name: "Unrepaired" });
    const result = await createJobCreateTool(
      "main",
      callerIn(project.id, "agent:main:aa:broken-job"),
    ).execute("tool", {
      title: "Cannot start yet",
      description: "The Project has no default Workspace.",
      autoRun: false,
    });

    expect(textBody(result)).toMatchObject({
      error: "project_default_workspace_unavailable",
      projectId: project.id,
      repair: expect.stringContaining("set_default_workspace"),
    });
  });
});
