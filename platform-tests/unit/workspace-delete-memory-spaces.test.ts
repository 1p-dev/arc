import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  deleteMemorySystem,
  registerMemorySystem,
} from "../../runtime/src/knowledge/memory-systems.js";
import {
  forgetAgentWorkspaces,
  workspaceCreate,
  workspaceDelete,
  workspaceList,
} from "../../runtime/src/workspaces/manager.js";

/**
 * agency-agent#901 at its source: deleting a workspace that still holds a
 * registered Memory Space left the Space outside every workspace, and Sleep
 * turned it off for good. Deleting such a workspace is refused, by name, with
 * what to do instead. A Space another workspace also contains is not stranded,
 * and deleting an agent (which removes its workspace rows its own way) keeps
 * working.
 */

let directory: string;
let previousWorkspaceBase: string | undefined;

function scaffoldSpace(root: string, title: string): void {
  mkdirSync(join(root, "system"), { recursive: true });
  mkdirSync(join(root, "memory", "inbox"), { recursive: true });
  writeFileSync(join(root, "README.md"), `# ${title}\n\nNotes kept for the tests.\n`);
  writeFileSync(join(root, "READ.md"), "Read it.\n");
  writeFileSync(join(root, "WRITE.md"), "Write to memory/inbox/.\n");
  writeFileSync(
    join(root, "system", "access.json"),
    JSON.stringify({
      audience: "internal",
      owners: [],
      agents: { "*": { r: true, w: true, s: true } },
    }),
  );
}

async function workspaceAt(name: string, localPath: string) {
  mkdirSync(localPath, { recursive: true });
  return workspaceCreate({ name, localPath });
}

function spaceAt(slug: string, workspacePath: string, root: string, title: string) {
  scaffoldSpace(root, title);
  return registerMemorySystem({ slug, workspace_path: workspacePath, system_root: root });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "workspace-delete-memory-spaces-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
});

afterEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousWorkspaceBase === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
  rmSync(directory, { recursive: true, force: true });
});

describe("deleting a workspace that holds a Memory Space", () => {
  it("is refused, naming the Space and what to do, and the workspace stays", async () => {
    const folder = join(directory, "client-notes");
    const workspace = await workspaceAt("Client notes", folder);
    spaceAt("client-notes", folder, folder, "Client notes");

    await expect(workspaceDelete(workspace.id)).rejects.toThrow(
      /cannot_delete_workspace_holding_memory_spaces: "Client notes" holds Memory Space "Client notes" \(client-notes\).*move it to Trash or unregister it first/,
    );
    expect((await workspaceList()).map((row) => row.id)).toContain(workspace.id);
  });

  it("names every Space it would strand, including one deeper inside", async () => {
    const folder = join(directory, "team");
    const workspace = await workspaceAt("Team", folder);
    spaceAt("team-a", folder, join(folder, "memories", "team-a"), "Team A");
    spaceAt("team-b", folder, join(folder, "memories", "team-b"), "Team B");

    await expect(workspaceDelete(workspace.id)).rejects.toThrow(
      /Memory Spaces "Team A" \(team-a\), "Team B" \(team-b\).*move them to Trash or unregister them first/,
    );
  });

  it("is allowed once the Space is unregistered", async () => {
    const folder = join(directory, "retired");
    const workspace = await workspaceAt("Retired", folder);
    spaceAt("retired-space", folder, folder, "Retired");
    deleteMemorySystem("retired-space");

    await expect(workspaceDelete(workspace.id)).resolves.toEqual({
      deleted: true,
      id: workspace.id,
    });
  });

  it("is allowed when another workspace still contains the Space", async () => {
    const outer = join(directory, "outer");
    const inner = join(outer, "inner");
    const outerWorkspace = await workspaceAt("Outer", outer);
    await workspaceAt("Inner", inner);
    spaceAt("inner-space", inner, inner, "Inner space");

    await expect(workspaceDelete(outerWorkspace.id)).resolves.toEqual({
      deleted: true,
      id: outerWorkspace.id,
    });
  });

  it("does not stand in the way of deleting an agent", async () => {
    const folder = join(directory, "workspaces", "lena");
    const workspace = await workspaceAt("Lena", folder);
    getOrchestrationDb()
      .prepare("UPDATE workspaces SET agentId = ?, kind = 'agent' WHERE id = ?")
      .run("lena", workspace.id);
    spaceAt("lena-mem", folder, join(folder, "memory"), "Lena memory");

    expect(forgetAgentWorkspaces("lena")).toEqual([workspace.id]);
    expect((await workspaceList()).map((row) => row.id)).not.toContain(workspace.id);
  });
});
