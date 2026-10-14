import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  ensureDefaultWorkspace,
  workspaceCreate,
  workspaceDelete,
  workspaceList,
} from "../../runtime/src/workspaces/manager.js";

/**
 * v0.3.280 shakedown: a workspace was deleted, and a new workspace with the
 * same name started out holding the deleted one's files. Deleting a workspace
 * keeps its files on purpose (the tool and the Workspaces page both say so),
 * so the defect was on the other side: a new workspace took `<base>/<slug>`
 * with `mkdir -p` and adopted whatever was there. A new workspace now gets a
 * folder nothing else holds.
 */

let directory: string;
let base: string;
let previousWorkspaceBase: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "workspace-create-fresh-folder-"));
  base = join(directory, "workspaces");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = base;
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

describe("a new workspace gets a folder of its own", () => {
  it("never starts out holding a deleted workspace's files", async () => {
    const first = await workspaceCreate({ name: "Research" });
    writeFileSync(join(first.localPath, "findings.md"), "the old workspace's notes\n");
    await workspaceDelete(first.id);

    const second = await workspaceCreate({ name: "Research" });

    expect(second.localPath).not.toBe(first.localPath);
    expect(readdirSync(second.localPath)).toEqual([]);
    expect(second.slug).toBe("research-2");
    // Delete keeps files, as it says it does: the old notes are still where
    // they were, and nothing registers them now.
    expect(readFileSync(join(first.localPath, "findings.md"), "utf8")).toBe("the old workspace's notes\n");
    expect((await workspaceList()).map((workspace) => workspace.localPath)).not.toContain(first.localPath);
  });

  it("does not share a folder between two live workspaces with one name", async () => {
    const first = await workspaceCreate({ name: "Notes" });
    const second = await workspaceCreate({ name: "Notes" });

    expect(first.localPath).toBe(join(base, "notes"));
    expect(second.localPath).toBe(join(base, "notes-2"));
  });

  it("does not hand a workspace named Default the default workspace's folder", async () => {
    const defaultWorkspace = await ensureDefaultWorkspace();
    const named = await workspaceCreate({ name: "Default" });

    expect(named.localPath).not.toBe(defaultWorkspace.localPath);
  });

  it("skips a folder a registered workspace names even when it is gone from disk", async () => {
    const first = await workspaceCreate({ name: "Drafts" });
    rmSync(first.localPath, { recursive: true, force: true });

    const second = await workspaceCreate({ name: "Drafts" });

    expect(second.localPath).not.toBe(first.localPath);
  });

  it("keeps a hostile name inside the workspace base", async () => {
    const workspace = await workspaceCreate({ name: "../../outside/.env" });

    expect(workspace.localPath.startsWith(`${base}/`)).toBe(true);
    expect(workspace.slug).not.toContain("/");
    expect(existsSync(join(directory, "outside"))).toBe(false);
  });

  it("still registers an explicit folder with the files already in it", async () => {
    const folder = join(directory, "operator-folder");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "keep.md"), "mine\n");

    const workspace = await workspaceCreate({ name: "Operator folder", localPath: folder });

    expect(workspace.localPath).toBe(folder);
    expect(existsSync(join(folder, "keep.md"))).toBe(true);
  });
});
