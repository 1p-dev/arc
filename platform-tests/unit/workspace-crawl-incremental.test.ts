import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// The workspace scope is crawled on every `workspace.files.updated`, and mai
// logged 2,388 crawls on 30 Nov 2026, some of workspaces holding 39k-125k
// files. A crawl used to list every folder and stat every kept file whatever
// had changed (whole-scan audit row 9). It now keeps what the disk says is
// unchanged: a folder is listed again only when its mtime moved, and a kept
// file is stat'ed again only when its folder moved or the event named it.
//
// These tests hold the crawl to two things at once: it does only the work of
// what changed (the counters), and it returns exactly what a fresh crawl of the
// same tree returns (the comparison with a crawl that kept nothing).

let workspace: { id: string; localPath: string; name?: string; slug?: string; description?: string } | null = null;

vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceGet: async () => workspace,
  workspaceList: async () => (workspace ? [workspace] : []),
}));

vi.mock("../../runtime/src/jobs/store/jobs.js", () => ({ getJob: async () => null }));
vi.mock("../../runtime/src/jobs/store/activities.js", () => ({ listActivities: async () => [] }));
vi.mock("../../runtime/src/jobs/store/runs.js", () => ({ listRuns: async () => [] }));
vi.mock("../../runtime/src/jobs/store/tasks.js", () => ({ listTasks: async () => [] }));

const { buildWorkspaceFileSearchScope, resetWorkspaceCrawlsForTests, workspaceCrawlCounters } = await import(
  "../../runtime/src/search/search-documents.js"
);

let root = "";
const OLD = 1_700_000_000_000;
const FOLDERS = 12;
const FILES_PER_FOLDER = 10;

function writeFile(relative: string, contents: string, mtimeMs = OLD): void {
  const abs = path.join(root, relative);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
  fs.utimesSync(abs, new Date(mtimeMs), new Date(mtimeMs));
}

/** Date every folder in the past, so none is inside the racy window and a kept listing is trusted. */
function ageFolders(dir = root): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      ageFolders(path.join(dir, entry.name));
    }
  }
  fs.utimesSync(dir, new Date(OLD), new Date(OLD));
}

function counters() {
  return { ...workspaceCrawlCounters };
}

function since(before: ReturnType<typeof counters>) {
  return {
    folderReads: workspaceCrawlCounters.folderReads - before.folderReads,
    folderStats: workspaceCrawlCounters.folderStats - before.folderStats,
    fileStats: workspaceCrawlCounters.fileStats - before.fileStats,
  };
}

/** What a crawl that kept nothing returns for the same tree. */
async function freshScope() {
  resetWorkspaceCrawlsForTests();
  return buildWorkspaceFileSearchScope("ws-i");
}

function summary(scope: Awaited<ReturnType<typeof buildWorkspaceFileSearchScope>>) {
  return {
    fingerprint: scope.fingerprint,
    fileCount: scope.fileCount,
    files: [...scope.files.entries()],
    documents: scope.documents(),
  };
}

beforeEach(() => {
  resetWorkspaceCrawlsForTests();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ws-crawl-inc-"));
  workspace = { id: "ws-i", localPath: root, name: "Inc", slug: "inc", description: "kept crawl" };
  for (let f = 0; f < FOLDERS; f++) {
    for (let i = 0; i < FILES_PER_FOLDER; i++) {
      writeFile(`area-${f % 3}/folder-${f}/note-${i}.md`, `note ${f}/${i}`);
      writeFile(`area-${f % 3}/folder-${f}/image-${i}.png`, "x");
    }
  }
  ageFolders();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("kept workspace crawl", () => {
  it("lists no folder again and stats nothing a hint does not name when the tree is unchanged", async () => {
    const first = await buildWorkspaceFileSearchScope("ws-i");
    expect(first.fileCount).toBe(FOLDERS * FILES_PER_FOLDER);

    const before = counters();
    const again = await buildWorkspaceFileSearchScope("ws-i", { changedPaths: [] });
    const work = since(before);

    expect(again.fingerprint).toBe(first.fingerprint);
    expect(work.folderReads).toBe(0);
    expect(work.fileStats).toBe(0);
    // One stat per folder: the root, three areas and twelve folders.
    expect(work.folderStats).toBe(1 + 3 + FOLDERS);
  });

  it("re-stats every kept file but lists no folder when the event names nothing", async () => {
    await buildWorkspaceFileSearchScope("ws-i");
    const before = counters();
    await buildWorkspaceFileSearchScope("ws-i");
    const work = since(before);

    expect(work.folderReads).toBe(0);
    expect(work.fileStats).toBe(FOLDERS * FILES_PER_FOLDER);
  });

  it("sees a new file at once, listing only its folder and stat'ing only that folder's files", async () => {
    await buildWorkspaceFileSearchScope("ws-i");
    writeFile("area-1/folder-4/new.md", "fresh");

    const before = counters();
    const scope = await buildWorkspaceFileSearchScope("ws-i", { changedPaths: [] });
    const work = since(before);

    expect(scope.files.has("area-1/folder-4/new.md")).toBe(true);
    expect(work.folderReads).toBe(1);
    expect(work.fileStats).toBe(FILES_PER_FOLDER + 1);
    expect(summary(scope)).toEqual(summary(await freshScope()));
  });

  it("sees an in-place edit the hint names, and stats only that file", async () => {
    const first = await buildWorkspaceFileSearchScope("ws-i");
    writeFile("area-2/folder-5/note-3.md", "a longer rewrite of the note", OLD + 60_000);

    const before = counters();
    const scope = await buildWorkspaceFileSearchScope("ws-i", { changedPaths: ["area-2/folder-5/note-3.md"] });
    const work = since(before);

    expect(scope.fingerprint).not.toBe(first.fingerprint);
    expect(scope.files.get("area-2/folder-5/note-3.md")).toBe(`${"a longer rewrite of the note".length}:${new Date(OLD + 60_000).toISOString()}`);
    expect(work.folderReads).toBe(0);
    expect(work.fileStats).toBe(1);
    expect(summary(scope)).toEqual(summary(await freshScope()));
  });

  it("sees an in-place edit when the event names nothing", async () => {
    await buildWorkspaceFileSearchScope("ws-i");
    writeFile("area-0/folder-3/note-0.md", "same mtime, other size");

    const scope = await buildWorkspaceFileSearchScope("ws-i");
    expect(summary(scope)).toEqual(summary(await freshScope()));
  });

  it("re-stats the files below a folder the hint names", async () => {
    await buildWorkspaceFileSearchScope("ws-i");
    writeFile("area-0/folder-6/note-1.md", "edited below a named folder", OLD + 5_000);

    const before = counters();
    const scope = await buildWorkspaceFileSearchScope("ws-i", { changedPaths: ["area-0/folder-6"] });
    const work = since(before);

    expect(work.fileStats).toBe(FILES_PER_FOLDER);
    expect(summary(scope)).toEqual(summary(await freshScope()));
  });

  it("drops a deleted file and a deleted folder", async () => {
    await buildWorkspaceFileSearchScope("ws-i");
    fs.rmSync(path.join(root, "area-1/folder-1/note-2.md"));
    fs.rmSync(path.join(root, "area-2/folder-2"), { recursive: true });

    const scope = await buildWorkspaceFileSearchScope("ws-i", { changedPaths: [] });
    expect(scope.files.has("area-1/folder-1/note-2.md")).toBe(false);
    expect([...scope.files.keys()].some((p) => p.startsWith("area-2/folder-2/"))).toBe(false);
    expect(summary(scope)).toEqual(summary(await freshScope()));
  });

  it("sees a new folder with files, and a file replaced by rename", async () => {
    await buildWorkspaceFileSearchScope("ws-i");
    writeFile("area-0/brand-new/deep/inside.md", "new tree");
    const tmp = path.join(root, "area-1/folder-7/.tmp-write");
    fs.writeFileSync(tmp, "replaced through a rename, the way editors save");
    fs.renameSync(tmp, path.join(root, "area-1/folder-7/note-0.md"));

    const scope = await buildWorkspaceFileSearchScope("ws-i", { changedPaths: [] });
    expect(scope.files.has("area-0/brand-new/deep/inside.md")).toBe(true);
    expect(summary(scope)).toEqual(summary(await freshScope()));
  });

  it("starts afresh when the workspace moves to another folder", async () => {
    await buildWorkspaceFileSearchScope("ws-i");
    const moved = fs.mkdtempSync(path.join(os.tmpdir(), "ws-crawl-moved-"));
    try {
      fs.writeFileSync(path.join(moved, "only.md"), "moved");
      workspace = { id: "ws-i", localPath: moved, name: "Inc", slug: "inc", description: "kept crawl" };
      const scope = await buildWorkspaceFileSearchScope("ws-i", { changedPaths: [] });
      expect([...scope.files.keys()]).toEqual(["only.md"]);
    } finally {
      fs.rmSync(moved, { recursive: true, force: true });
    }
  });

  it("keeps the same capped selection as a fresh crawl over a series of changes", async () => {
    // The 5,000-file cap must pick the same files (#544) however the kept crawl got there.
    await buildWorkspaceFileSearchScope("ws-i");
    const steps: Array<() => void> = [
      () => writeFile("area-0/folder-0/a-first.md", "sorts early"),
      () => fs.rmSync(path.join(root, "area-0/folder-0/note-5.md")),
      () => writeFile("area-2/folder-11/note-9.md", "edit", OLD + 1_000),
      () => fs.renameSync(path.join(root, "area-1/folder-1"), path.join(root, "area-1/folder-1-renamed")),
      () => fs.mkdirSync(path.join(root, "area-1/node_modules/pkg"), { recursive: true }),
      () => writeFile("area-1/node_modules/pkg/index.js", "skipped"),
    ];
    for (const step of steps) {
      step();
      const kept = summary(await buildWorkspaceFileSearchScope("ws-i"));
      // freshScope() drops what is kept; build the kept crawl back for the next step.
      expect(kept).toEqual(summary(await freshScope()));
    }
  });
});
