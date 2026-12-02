import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// #544. Two crawlers walk the same workspace tree: the plugin's, which produces
// the documents the runtime ships, and the search-indexer's, which produces the
// documents a reconcile compares them against. They are separate code in
// separate packages, and nothing but this test makes them agree.
//
// Below the file cap agreement is free, because both return everything. AT the
// cap it is not: each keeps a subset, and the subset is only the same if both
// choose it the same way. The cap used to be applied inside each walk, so each
// kept the first N in ITS OWN traversal order -- two arbitrary prefixes of two
// independent walks. Sorting before truncating is what makes the choice a
// property of the tree rather than of the walk.
//
// This is the defect's input pinned: the two producers disagreeing about what a
// workspace contains, which is #522 in a different pair.

let workspace: { id: string; localPath: string; name?: string; slug?: string; description?: string } | null = null;

vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceGet: async () => workspace,
  workspaceList: async () => (workspace ? [workspace] : []),
}));

// One vi.mock per runtime module: the four readers came off ONE seam and now
// come from four modules, and a single double left on the seam would be inert
// against a runtime module that imports them directly.
vi.mock("../../runtime/src/jobs/store/jobs.js", () => ({ getJob: async () => null }));
vi.mock("../../runtime/src/jobs/store/activities.js", () => ({ listActivities: async () => [] }));
vi.mock("../../runtime/src/jobs/store/runs.js", () => ({ listRuns: async () => [] }));
vi.mock("../../runtime/src/jobs/store/tasks.js", () => ({ listTasks: async () => [] }));

const { buildWorkspaceFileSearchScope } = await import("../../runtime/src/search/search-documents.js");
const { iterateWorkspaceScopes } = await import("../../services/search-indexer/src/sources/plugin-db.js");

let root = "";
let dbPath = "";

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "crawler-agree-"));
  dbPath = path.join(root, "plugin.db");
  workspace = { id: "ws-x", localPath: path.join(root, "tree"), name: "Alpha", slug: "alpha", description: "first" };

  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE workspaces (id TEXT, slug TEXT, localPath TEXT, name TEXT, description TEXT)`);
  db.prepare(`INSERT INTO workspaces (id, slug, localPath, name, description) VALUES (?, ?, ?, ?, ?)`)
    .run("ws-x", "alpha", workspace.localPath, "Alpha", "first");
  db.close();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the two workspace crawlers", () => {
  it("retain the SAME files when the workspace is over the cap", async () => {
    // 5,001 files, so exactly one is over the 5,000 cap and both crawlers have to
    // drop the same one. Spread over many directories, because it is directory
    // order that differs between two independent walks.
    const CAP = 5000;
    for (let index = 0; index <= CAP; index += 1) {
      const relative = `dir-${String(index % 50).padStart(2, "0")}/file-${String(index).padStart(5, "0")}.md`;
      const abs = path.join(workspace!.localPath, relative);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, `body ${index}`);
    }

    const pluginScope = await buildWorkspaceFileSearchScope("ws-x");
    const pluginPaths = pluginScope.documents().map((document) => document.workspace_path as string);

    const scopes = [...iterateWorkspaceScopes(dbPath, path.join(root, "unused-base"))];
    expect(scopes, "the indexer must find the one workspace").toHaveLength(1);
    const indexerPaths = scopes[0]!.documents.map((document) => document.workspace_path as string);

    // Both truncated, so the disagreement is possible at all.
    expect(pluginScope.fileCount).toBe(CAP);
    expect(indexerPaths).toHaveLength(CAP);

    expect(
      indexerPaths,
      "the gateway and the indexer must hold the same files, or a reconcile compares two different workspaces",
    ).toEqual(pluginPaths);

    // And the shared choice is the lexicographic prefix, which is what lets two
    // walks that never meet arrive at the same answer.
    expect(pluginPaths[0]).toBe("dir-00/file-00000.md");
    expect(pluginPaths.at(-1)).toBe("dir-49/file-04949.md");
    expect(pluginPaths).not.toContain("dir-49/file-04999.md");
  });

  it("agree on skipping tmp/ (any depth below workspace root), scratch/dep dirs, and prompt captures", async () => {
    const write = (rel: string) => {
      const abs = path.join(workspace!.localPath, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, `content for ${rel}`);
    };

    // Kept (even though workspace.localPath itself sits under os.tmpdir() / /tmp):
    write("notes.md");
    write("tmp.txt");
    write("captures/notes.json");
    write("sub/keep.md");

    // Ignored by both crawlers:
    write("tmp/scratch.md");
    write("sub/deep/tmp/fixture.md");
    write(".cache/index.json");
    write("node_modules/pkg/readme.md");
    write("__pycache__/mod.txt");
    write("venv/info.txt");
    write("captures/0123456789abcdef0123456789abcdef.json");

    const pluginScope = await buildWorkspaceFileSearchScope("ws-x");
    const pluginPaths = pluginScope.documents().map((document) => document.workspace_path as string);

    const scopes = [...iterateWorkspaceScopes(dbPath, path.join(root, "unused-base"))];
    expect(scopes).toHaveLength(1);
    const indexerPaths = scopes[0]!.documents.map((document) => document.workspace_path as string);

    expect(pluginPaths).toEqual(["captures/notes.json", "notes.md", "sub/keep.md", "tmp.txt"]);
    expect(indexerPaths).toEqual(pluginPaths);
  });
});
