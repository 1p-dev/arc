import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { createProject, setProjectLink, setSessionProjectId } from "player-one/plugin-sdk/projects";
import { workspaceCreate } from "../../runtime/src/workspaces/manager.js";
import {
  createWorkspaceListFilesTool,
  createWorkspaceSearchTool,
  createWorkspaceUpdateTool,
} from "../../runtime/src/workspaces/tools.js";
import type { Workspace } from "../../runtime/src/orchestration/types.js";

/**
 * Three of the workspace tool factories had no test naming them at all:
 * workspace_update, workspace_list_files and workspace_search. Two are the
 * read side an agent uses constantly, and workspace_update is the only one of
 * the group that demands MANAGE rather than USE. Written before the module
 * moved to the runtime.
 *
 * The access decider itself is pinned in workspace-project-access.test.ts;
 * what these cases pin is which requirement each TOOL asks it for.
 * workspace_show was replaced by the `panels` tool, whose containment checks
 * (relative, absolute and symlinked escapes) are in
 * runtime/src/panels/service.test.ts.
 */
let directory: string;
let previousWorkspaceBase: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "workspace-tools-uncovered-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousWorkspaceBase === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
  rmSync(directory, { recursive: true, force: true });
});

function payload<T = Record<string, unknown>>(result: unknown): T {
  const blocks = (result as { content: Array<{ text: string }> }).content;
  return JSON.parse(blocks[0]!.text) as T;
}

async function createWorkspace(input: { name: string; projectIds: string[] }): Promise<Workspace> {
  const localPath = join(directory, input.name.toLowerCase().replaceAll(" ", "-"));
  mkdirSync(localPath, { recursive: true });
  return workspaceCreate({ name: input.name, localPath, projectIds: input.projectIds });
}

describe("workspace_update is the only one of the four that needs manage", () => {
  it("refuses a use-only caller, while list_files on the same workspace answers", async () => {
    const project = createProject({ name: "Use only project" });
    const workspace = await createWorkspace({ name: "Use only", projectIds: [project.id] });
    writeFileSync(join(directory, "use-only", "note.md"), "hello");
    setSessionProjectId("agent:worker-a:current", project.id);
    const context = { agentId: "worker-a", sessionKey: "agent:worker-a:current" };

    const refused = payload<{ status: string; error: string; message: string }>(
      await createWorkspaceUpdateTool(context).execute("1", {
        workspaceId: workspace.id,
        name: "Renamed by a caller who may only use it",
      }),
    );
    // The error payload is flat -- `error` is the code and `message` carries the
    // decider's own word -- so a caller cannot tell manage-refused from
    // not-found without reading the message.
    expect(refused.status).toBe("error");
    expect(refused.error).toBe("workspace_update_failed");
    expect(refused.message).toBe("workspace_manage_access_required");

    const listed = payload<Array<{ name: string }>>(
      await createWorkspaceListFilesTool(context).execute("2", { workspaceId: workspace.id }),
    );
    expect(listed.map((entry) => entry.name)).toContain("note.md");
  });

  it("renames for a caller the project grants manage", async () => {
    const project = createProject({ name: "Managed project" });
    const workspace = await createWorkspace({ name: "Managed", projectIds: [project.id] });
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: workspace.id,
      access: "manage",
    });
    setSessionProjectId("agent:worker-a:current", project.id);
    const context = { agentId: "worker-a", sessionKey: "agent:worker-a:current" };

    const updated = payload<{ name: string; message: string }>(
      await createWorkspaceUpdateTool(context).execute("1", {
        workspaceId: workspace.id,
        name: "Renamed",
      }),
    );
    expect(updated.name).toBe("Renamed");
    expect(
      (getDb().prepare("SELECT name FROM workspaces WHERE id = ?").get(workspace.id) as { name: string }).name,
    ).toBe("Renamed");
  });
});

describe("workspace_search", () => {
  it("matches on content as well as name and reports the file it found", async () => {
    const project = createProject({ name: "Search project" });
    const workspace = await createWorkspace({ name: "Searchable", projectIds: [project.id] });
    const root = join(directory, "searchable");
    writeFileSync(join(root, "notes.md"), "the needle is in here\n");
    writeFileSync(join(root, "needle-by-name.txt"), "nothing relevant\n");
    setSessionProjectId("agent:worker-a:current", project.id);
    const context = { agentId: "worker-a", sessionKey: "agent:worker-a:current" };

    const hits = payload<Array<{ path: string }>>(
      await createWorkspaceSearchTool(context).execute("1", {
        workspaceId: workspace.id,
        query: "needle",
      }),
    );
    const paths = hits.map((hit) => hit.path);
    expect(paths).toContain("notes.md");
    expect(paths).toContain("needle-by-name.txt");
  });

  it("reads with USE, so a use-only caller can still search", async () => {
    const project = createProject({ name: "Use only search" });
    const workspace = await createWorkspace({ name: "Use only search ws", projectIds: [project.id] });
    writeFileSync(join(directory, "use-only-search-ws", "found.md"), "needle\n");
    setSessionProjectId("agent:worker-a:current", project.id);

    const hits = payload<Array<{ path: string }>>(
      await createWorkspaceSearchTool({
        agentId: "worker-a",
        sessionKey: "agent:worker-a:current",
      }).execute("1", { workspaceId: workspace.id, query: "needle" }),
    );
    expect(hits.map((hit) => hit.path)).toContain("found.md");
  });
});
