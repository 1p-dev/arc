import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import { createProject, setProjectLink } from "../../plugin/src/projects.js";
import { createProvisionedProject } from "../../plugin/src/project-setup.js";
import { listJobs } from "../../plugin/src/registry.js";
import {
  createJobCreateTool,
  resolveJobCreatedBySession,
} from "../../plugin/src/tools/job-create.js";
import { workspaceCreate } from "../../plugin/src/tools/workspace-manager.js";

let directory: string;
let previousWorkspaceBase: string | undefined;

function textBody(result: Awaited<ReturnType<ReturnType<typeof createJobCreateTool>["execute"]>>) {
  const text = result.content.find((item) => item.type === "text")?.text;
  return JSON.parse(String(text)) as Record<string, any>;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "job-project-workspace-"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
  setEasyDbPathForTests(join(directory, "easy.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeEasyDb();
  closeDb();
  setEasyDbPathForTests(null);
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
});

describe("job Project default Workspace", () => {
  it("uses the resolved Project default when no Workspace is supplied", async () => {
    const setup = await createProvisionedProject({ name: "Delivery" });
    const result = await createJobCreateTool("main", "agent:main:aa:new-job").execute("tool", {
      title: "Prepare launch notes",
      description: "Prepare the launch notes.",
      project_id: setup.project.id,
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
    const result = await createJobCreateTool("main", "agent:main:aa:explicit-job").execute("tool", {
      title: "Use chosen files",
      description: "Use the explicitly selected Workspace.",
      project_id: setup.project.id,
      workspaces: [{ provider: "local", uri: explicit.localPath }],
      autoRun: false,
    });
    const job = textBody(result);

    expect(job.workspaces[0]).toMatchObject({
      uri: explicit.localPath,
      workspaceId: explicit.id,
    });
  });

  it("rejects a registered explicit Workspace without Project manage access", async () => {
    const setup = await createProvisionedProject({ name: "No write access" });
    const explicit = await workspaceCreate({
      name: "Read-only files",
      localPath: join(directory, "read-only-files"),
      projectIds: [setup.project.id],
    });

    const result = await createJobCreateTool("main", "agent:main:aa:read-only-job").execute(
      "tool",
      {
        title: "Do not write here",
        description: "The explicit Workspace is use-only.",
        project_id: setup.project.id,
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
      "agent:main:aa:unregistered-job",
    ).execute("tool", {
      title: "Do not create here",
      description: "The local path is not a registered Workspace.",
      project_id: setup.project.id,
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

    const result = await createJobCreateTool("main", "agent:main:aa:cross-project-job").execute(
      "tool",
      {
        title: "Do not cross Projects",
        description: "The explicit Workspace belongs to another Project.",
        project_id: setup.project.id,
        workspaces: [{ provider: "local", uri: explicit.localPath }],
        autoRun: false,
      },
    );

    expect(textBody(result)).toMatchObject({
      error: "workspace_not_found_or_inaccessible",
      workspaceId: explicit.id,
    });
    expect(await listJobs()).toEqual([]);
  });

  it("fails closed before creating a job when the Project default is missing", async () => {
    const project = createProject({ name: "Unrepaired" });
    const result = await createJobCreateTool("main", "agent:main:aa:broken-job").execute("tool", {
      title: "Cannot start yet",
      description: "The Project has no default Workspace.",
      project_id: project.id,
      autoRun: false,
    });

    expect(textBody(result)).toMatchObject({
      error: "project_default_workspace_unavailable",
      projectId: project.id,
      repair: expect.stringContaining("set_default_workspace"),
    });
  });
});
