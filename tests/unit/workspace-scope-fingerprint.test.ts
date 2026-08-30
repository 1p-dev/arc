import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// The workspace file scope is rebuilt on every `workspace.files.updated`, and a
// scheduled sync emits one a minute per mounted workspace whether or not it
// moved a file. The fingerprint is what lets the caller skip the rebuild, so it
// has to change exactly when the documents would.

let workspace: { id: string; localPath: string; name?: string; slug?: string; description?: string } | null = null;

vi.mock("../../easyclaw/src/workspaces/manager.js", () => ({
  workspaceGet: async () => workspace,
  workspaceList: async () => (workspace ? [workspace] : []),
}));

// One vi.mock per gateway module: the four readers came off ONE seam and now
// come from four modules, and a single double left on the seam would be inert
// against a gateway module that imports them directly.
vi.mock("../../easyclaw/src/jobs/store/jobs.js", () => ({ getJob: async () => null }));
vi.mock("../../easyclaw/src/jobs/store/activities.js", () => ({ listActivities: async () => [] }));
vi.mock("../../easyclaw/src/jobs/store/runs.js", () => ({ listRuns: async () => [] }));
vi.mock("../../easyclaw/src/jobs/store/tasks.js", () => ({ listTasks: async () => [] }));

const { buildWorkspaceFileSearchScope } = await import("../../easyclaw/src/search/search-documents.js");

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

  it("keeps the SAME files at the cap when the directory order changes", async () => {
    // #544. The cap was applied inside the walk, so the retained set was the
    // first N in traversal order -- an arbitrary prefix. Membership therefore
    // depended on directory iteration order, which is not a property anything
    // guarantees: it is stable for an unchanged directory on ext4, but it is not
    // a contract, and it is not the same across filesystems, across a restore,
    // or between this crawler and the indexer's, which must select the same
    // files or the two disagree about what the workspace contains (#522).
    //
    // So the fixture forces the order to move rather than hoping it does. This
    // is what "sort first, cap second" buys: membership defined by the tree, not
    // by the order the walk happened to see it in.
    const CAP = 5000;
    for (let index = 0; index <= CAP; index += 1) {
      writeFile(
        `dir-${String(index % 50).padStart(2, "0")}/file-${String(index).padStart(5, "0")}.md`,
        `body ${index}`,
      );
    }

    const first = await buildWorkspaceFileSearchScope("ws-a");
    // The cap is engaged, so the crawl is genuinely truncating.
    expect(first.fileCount).toBe(CAP);

    const readdir = fs.promises.readdir as (...args: unknown[]) => Promise<unknown[]>;
    const reversed = async (...args: unknown[]) => (await readdir(...args)).reverse();
    const spy = vi
      .spyOn(fs.promises, "readdir")
      .mockImplementation(reversed as unknown as typeof fs.promises.readdir);
    let reordered: Awaited<ReturnType<typeof buildWorkspaceFileSearchScope>>;
    try {
      reordered = await buildWorkspaceFileSearchScope("ws-a");
    } finally {
      spy.mockRestore();
    }

    expect(
      reordered.fingerprint,
      "the same tree read in a different directory order must yield the same files",
    ).toBe(first.fingerprint);

    // And the set is the lexicographically-first CAP, so both crawlers can agree
    // on it without sharing a traversal.
    const paths = first.documents().map((document) => document.workspace_path as string);
    expect(paths).toHaveLength(CAP);
    expect([...paths].sort()).toEqual(paths);
    expect(paths[0]).toBe("dir-00/file-00000.md");
    // Exactly one file is over the cap, and it is the lexicographically last --
    // dir-49 holds the indices congruent to 49, so 04999 is the largest path.
    expect(paths).not.toContain("dir-49/file-04999.md");
    expect(paths.at(-1)).toBe("dir-49/file-04949.md");
  });
});
