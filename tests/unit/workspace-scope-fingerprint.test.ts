import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// The workspace file scope is rebuilt on every `workspace.files.updated`, and a
// scheduled sync emits one a minute per mounted workspace whether or not it
// moved a file. The fingerprint is what lets the caller skip the rebuild, so it
// has to change exactly when the documents would.

let workspace: { id: string; localPath: string; name?: string; slug?: string; description?: string } | null = null;

vi.mock("../../plugin/src/tools/workspace-manager.js", () => ({
  workspaceGet: async () => workspace,
  workspaceList: async () => (workspace ? [workspace] : []),
}));

vi.mock("../../plugin/src/registry.js", () => ({
  getJob: async () => null,
  listActivities: async () => [],
  listRuns: async () => [],
  listTasks: async () => [],
}));

const { buildWorkspaceFileSearchScope } = await import("../../plugin/src/events/search-documents.js");

let root = "";

/** Write a file with an explicit mtime so tests never depend on clock resolution. */
function writeFile(relative: string, contents: string, mtimeMs = 1_700_000_000_000): void {
  const abs = path.join(root, relative);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
  fs.utimesSync(abs, new Date(mtimeMs), new Date(mtimeMs));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ws-scope-"));
  workspace = { id: "ws-a", localPath: root, name: "Alpha", slug: "alpha", description: "first" };
  writeFile("notes.md", "hello");
  writeFile("nested/readme.md", "world");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("buildWorkspaceFileSearchScope", () => {
  it("returns the same fingerprint for an unchanged tree", async () => {
    const a = await buildWorkspaceFileSearchScope("ws-a");
    const b = await buildWorkspaceFileSearchScope("ws-a");

    expect(a.fileCount).toBe(2);
    expect(a.fingerprint).toBe(b.fingerprint);
    // Two runs of a stack-based crawl can visit directories in either order, so
    // a fingerprint that did not sort would differ here.
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes when a file's contents change", async () => {
    const before = await buildWorkspaceFileSearchScope("ws-a");
    writeFile("notes.md", "hello again", 1_700_000_500_000);
    const after = await buildWorkspaceFileSearchScope("ws-a");

    expect(after.fingerprint).not.toBe(before.fingerprint);
  });

  it("changes when a file is rewritten at the same mtime but a different size", async () => {
    const before = await buildWorkspaceFileSearchScope("ws-a");
    // Same timestamp, different bytes: mtime alone would miss this.
    writeFile("notes.md", "hello, a longer line entirely", 1_700_000_000_000);
    const after = await buildWorkspaceFileSearchScope("ws-a");

    expect(after.fingerprint).not.toBe(before.fingerprint);
  });

  it("changes when a file is added or removed", async () => {
    const before = await buildWorkspaceFileSearchScope("ws-a");

    writeFile("extra.md", "third");
    const added = await buildWorkspaceFileSearchScope("ws-a");
    expect(added.fingerprint).not.toBe(before.fingerprint);
    expect(added.fileCount).toBe(3);

    fs.rmSync(path.join(root, "extra.md"));
    const removed = await buildWorkspaceFileSearchScope("ws-a");
    expect(removed.fingerprint).toBe(before.fingerprint);
  });

  it("changes when the workspace is renamed without touching a file", async () => {
    const before = await buildWorkspaceFileSearchScope("ws-a");
    // name, slug and description are all in every document body, so metadata
    // has to be in the fingerprint or the index goes stale on a rename.
    workspace = { ...workspace!, name: "Renamed" };
    const renamed = await buildWorkspaceFileSearchScope("ws-a");
    expect(renamed.fingerprint).not.toBe(before.fingerprint);

    workspace = { ...workspace!, description: "second" };
    const redescribed = await buildWorkspaceFileSearchScope("ws-a");
    expect(redescribed.fingerprint).not.toBe(renamed.fingerprint);
  });

  it("builds documents only when asked", async () => {
    const scope = await buildWorkspaceFileSearchScope("ws-a");
    const documents = scope.documents();

    expect(documents).toHaveLength(2);
    expect(documents.map((d) => d.workspace_path).sort()).toEqual(["nested/readme.md", "notes.md"]);
    expect(documents[0]?.scope_key).toBe("workspace_files:ws-a");
    // The builder is a thunk, so calling it twice is the caller's choice rather
    // than work already paid for during the crawl.
    expect(scope.documents()).toHaveLength(2);
  });

  it("reports a distinct fingerprint for a workspace with no directory", async () => {
    const present = await buildWorkspaceFileSearchScope("ws-a");

    workspace = { id: "ws-a", localPath: path.join(root, "gone"), name: "Alpha" };
    const missing = await buildWorkspaceFileSearchScope("ws-a");
    expect(missing.fingerprint).not.toBe(present.fingerprint);
    expect(missing.documents()).toEqual([]);

    workspace = null;
    const absent = await buildWorkspaceFileSearchScope("ws-a");
    // Both absent cases agree, so a workspace that vanishes clears its scope
    // once and then stops re-clearing it every minute.
    expect(absent.fingerprint).toBe(missing.fingerprint);
  });
});
