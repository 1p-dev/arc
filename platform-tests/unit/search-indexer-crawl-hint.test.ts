import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainEvent } from "../../runtime/src/infra/domain-events/types.js";

// The search indexer's sink passes the paths the workspace watcher named on to
// the crawl, so a crawl after a watcher event re-stats what was named rather
// than every kept file (whole-scan audit row 9). Only the watcher's own events
// are taken at their word: any other event, or a watcher batch it cut short,
// makes the next crawl re-stat everything, as it always did.

let workspace: { id: string; localPath: string; name?: string; slug?: string; description?: string } | null = null;

vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceGet: async () => workspace,
  workspaceList: async () => (workspace ? [workspace] : []),
}));
vi.mock("../../runtime/src/jobs/store/jobs.js", () => ({ getJob: async () => null }));
vi.mock("../../runtime/src/jobs/store/activities.js", () => ({ listActivities: async () => [] }));
vi.mock("../../runtime/src/jobs/store/runs.js", () => ({ listRuns: async () => [] }));
vi.mock("../../runtime/src/jobs/store/tasks.js", () => ({ listTasks: async () => [] }));
vi.mock("../../runtime/src/infra/boot-profiler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/infra/boot-profiler.js")>()),
  bootTime: async (_label: string, fn: () => Promise<unknown>) => fn(),
}));

type Post = {
  scopeKey: string;
  documents?: Array<{ id: string; updated_at?: string }>;
  upserts?: Array<{ id: string; updated_at?: string }>;
};

let server: http.Server;
let received: Post[] = [];
let root = "";
let wsId = "";
let testIndex = 0;
const OLD = 1_700_000_000_000;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.url?.startsWith("/ingest/replace") || req.url?.startsWith("/ingest/patch")) {
        received.push(JSON.parse(body || "{}") as Post);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  process.env.SEARCH_INDEXER_URL = `http://127.0.0.1:${port}`;
  process.env.SEARCH_INDEXER_WORKSPACE_DEBOUNCE_MS = "0";
});

afterAll(async () => {
  delete process.env.SEARCH_INDEXER_URL;
  delete process.env.SEARCH_INDEXER_WORKSPACE_DEBOUNCE_MS;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const { createSearchIndexerSink, watcherChangedPaths } = await import("../../runtime/src/search/search-indexer.js");
const { workspaceCrawlCounters, resetWorkspaceCrawlsForTests } =
  await import("../../runtime/src/search/search-documents.js");

function writeFile(relative: string, contents: string, mtimeMs = OLD): void {
  const abs = path.join(root, relative);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
  fs.utimesSync(abs, new Date(mtimeMs), new Date(mtimeMs));
}

function ageFolders(dir = root): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      ageFolders(path.join(dir, entry.name));
    }
  }
  fs.utimesSync(dir, new Date(OLD), new Date(OLD));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await sleep(5);
  }
}

function filesEvent(payload?: Record<string, unknown>): DomainEvent {
  return {
    type: "workspace.files.updated",
    entityType: "workspace_files",
    entityId: wsId,
    workspaceId: wsId,
    scopeKey: `workspace_files:${wsId}`,
    createdAt: new Date(OLD).toISOString(),
    ...(payload ? { payload } : {}),
  };
}

function posts(): Post[] {
  return received.filter((post) => post.scopeKey === `workspace_files:${wsId}`);
}

beforeEach(() => {
  resetWorkspaceCrawlsForTests();
  received = [];
  root = fs.mkdtempSync(path.join(os.tmpdir(), "crawl-hint-"));
  wsId = `ws-hint-${++testIndex}`;
  workspace = { id: wsId, localPath: root, name: "Hint", slug: "hint", description: "named paths" };
  for (let i = 0; i < 40; i++) {
    writeFile(`docs/part-${i % 4}/note-${i}.md`, `note ${i}`);
  }
  ageFolders();
});

afterEach(async () => {
  await sleep(150);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("watcherChangedPaths", () => {
  it("takes the watcher's own paths at their word", () => {
    expect(watcherChangedPaths(filesEvent({ action: "fs_change", origin: "watcher", path: "a/b.md" }))).toEqual([
      "a/b.md",
    ]);
    expect(
      watcherChangedPaths(filesEvent({ action: "fs_change", origin: "watcher", paths: ["a.md", "b/c.md"] })),
    ).toEqual(["a.md", "b/c.md"]);
  });

  it("names nothing for a cut batch, another publisher, a pathless event or a workspace update", () => {
    expect(watcherChangedPaths(filesEvent({ origin: "watcher", paths: ["a.md"], pathsTruncated: true }))).toBeNull();
    expect(watcherChangedPaths(filesEvent({ action: "upload", origin: "user", path: "a.md" }))).toBeNull();
    expect(watcherChangedPaths(filesEvent({ action: "sync_all", origin: "sync" }))).toBeNull();
    expect(watcherChangedPaths(filesEvent({ origin: "watcher" }))).toBeNull();
    expect(watcherChangedPaths(filesEvent())).toBeNull();
    expect(
      watcherChangedPaths({ ...filesEvent({ origin: "watcher", path: "a.md" }), type: "workspace.updated" }),
    ).toBeNull();
  });
});

describe("search indexer sink passes the watcher's paths to the crawl", () => {
  it("re-stats only the named file after a watcher event, and every file after any other event", async () => {
    const sink = createSearchIndexerSink()!;
    await sink.handle(filesEvent({ action: "sync_all", origin: "sync" }));
    await waitFor(() => posts().length === 1, "first post");

    writeFile("docs/part-2/note-6.md", "rewritten in place", OLD + 60_000);
    const beforeNamed = workspaceCrawlCounters.fileStats;
    await sink.handle(filesEvent({ action: "fs_change", origin: "watcher", path: "docs/part-2/note-6.md" }));
    await waitFor(() => posts().length === 2, "post after the named edit");
    expect(workspaceCrawlCounters.fileStats - beforeNamed).toBe(1);
    const patch = posts()[1]?.upserts ?? [];
    expect(patch.map((doc) => doc.updated_at)).toEqual([new Date(OLD + 60_000).toISOString()]);

    // An edit nobody named is still found by the next event that names nothing.
    writeFile("docs/part-1/note-5.md", "edited where no watch reaches", OLD + 120_000);
    const beforeUnnamed = workspaceCrawlCounters.fileStats;
    await sink.handle(filesEvent({ action: "upload", origin: "user", path: "elsewhere.md" }));
    await waitFor(() => posts().length === 3, "post after the unnamed edit");
    expect(workspaceCrawlCounters.fileStats - beforeUnnamed).toBe(40);
  });

  it("sweeps once a debounce window has named more paths than it keeps", async () => {
    const sink = createSearchIndexerSink()!;
    await sink.handle(filesEvent({ action: "sync_all", origin: "sync" }));
    await waitFor(() => posts().length === 1, "first post");

    writeFile("docs/part-3/note-7.md", "edited, named among many", OLD + 30_000);
    const many = Array.from({ length: 600 }, (_, i) => `docs/elsewhere-${i}.md`);
    const before = workspaceCrawlCounters.fileStats;
    await sink.handle(filesEvent({ action: "fs_change", origin: "watcher", paths: many }));
    await waitFor(() => posts().length === 2, "post after the long batch");
    expect(workspaceCrawlCounters.fileStats - before).toBe(40);
  });
});
