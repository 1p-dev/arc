import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import type { DomainEvent, DomainEventSink } from "../../easyclaw/src/infra/domain-events/types.js";

// End-to-end cover for the skip wiring: the sink must post a workspace scope
// when it changed, stay silent when it did not, and -- the part worth an
// integration test -- must not remember a fingerprint whose post failed, or the
// index would stay stale for the life of the process with nothing in the log.
//
// The sink is driven through its real event handler against a real HTTP server.
// Two things make that deterministic: the debounce is set to 0 through the
// environment, because a shared fake clock let one test's sink fire inside
// another's; and every wait is a condition poll rather than a count of
// event-loop ticks, because ticks do not wait for a socket.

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

vi.mock("../../easyclaw/src/infra/boot-profiler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/infra/boot-profiler.js")>()),
  bootTime: async (_label: string, fn: () => Promise<unknown>) => fn(),
}));

// Since #535 a changed workspace ships a per-file patch rather than a whole-scope
// replace; for the skip wiring under test here both are "a post", so the fake
// indexer records either verb. The first post is always a whole-scope replace.
type Replace = { scopeKey: string; documents?: unknown[]; upserts?: unknown[]; deletes?: string[] };

let server: http.Server;
let replaces: Replace[] = [];
let respondWith = 200;
let root = "";
// A sink has no stop(), so one left mid-flush at teardown can still post later.
// Giving each test its own workspace id makes that harmless rather than racy.
let wsId = "";
let testIndex = 0;

function posts(): Replace[] {
  return replaces.filter((r) => r.scopeKey === `workspace_files:${wsId}`);
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.url?.startsWith("/ingest/replace") || req.url?.startsWith("/ingest/patch")) {
        replaces.push(JSON.parse(body || "{}") as Replace);
      }
      res.writeHead(respondWith, { "content-type": "application/json" });
      res.end(JSON.stringify(respondWith === 200 ? { ok: true } : { error: "boom" }));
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

const { createSearchIndexerSink } = await import("../../easyclaw/src/search/search-indexer.js");

function writeFile(relative: string, contents: string, mtimeMs = 1_700_000_000_000): void {
  const abs = path.join(root, relative);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
  fs.utimesSync(abs, new Date(mtimeMs), new Date(mtimeMs));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Poll until the condition holds, so a real socket has time to land. */
async function waitFor(condition: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

/** Long enough for a post to arrive if one were coming; used to assert silence. */
async function quiet(): Promise<void> {
  await sleep(150);
}

/**
 * A complete DomainEvent, so the sink is driven through the signature it
 * actually publishes. The handler reads type, entityId and payload only, but
 * the type is the contract and a partial event hides a rename of the rest.
 */
function workspaceEvent(
  type: DomainEvent["type"],
  entityType: DomainEvent["entityType"],
): DomainEvent {
  return {
    type,
    entityType,
    entityId: wsId,
    scopeKey: `${entityType}:${wsId}`,
    createdAt: new Date(1_700_000_000_000).toISOString(),
  };
}

async function fire(sink: DomainEventSink): Promise<void> {
  await sink.handle(workspaceEvent("workspace.files.updated", "workspace_files"));
}

beforeEach(() => {
  replaces = [];
  respondWith = 200;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "scope-skip-"));
  wsId = `ws-${++testIndex}`;
  workspace = { id: wsId, localPath: root, name: "Alpha", slug: "alpha", description: "first" };
  writeFile("notes.md", "hello");
});

afterEach(async () => {
  // Let an in-flight flush finish before the directory disappears, or it
  // re-crawls an absent workspace and posts an empty scope.
  await quiet();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("search indexer workspace scope skip", () => {
  it("posts the scope once, then stays silent while the tree is unchanged", async () => {
    const sink = createSearchIndexerSink()!;
    expect(sink).toBeTruthy();

    await fire(sink);
    await waitFor(() => posts().length === 1, "first post");
    expect(posts()[0]?.scopeKey).toBe(`workspace_files:${wsId}`);
    expect(posts()[0]?.documents).toHaveLength(1);

    // Three more scheduled passes over an unchanged workspace: the shape that
    // rebuilt 1,513 documents a minute for zero upserts before this.
    for (let pass = 0; pass < 3; pass++) {
      await fire(sink);
      await quiet();
    }
    expect(posts()).toHaveLength(1);
  });

  it("posts again once a file actually changes", async () => {
    const sink = createSearchIndexerSink()!;
    await fire(sink);
    await waitFor(() => posts().length === 1, "first post");
    await fire(sink);
    await quiet();
    expect(posts()).toHaveLength(1);

    writeFile("notes.md", "changed", 1_700_000_900_000);
    await fire(sink);
    await waitFor(() => posts().length === 2, "post after the change");

    await fire(sink);
    await quiet();
    expect(posts()).toHaveLength(2);
  });

  it("does not remember a fingerprint whose post failed", async () => {
    const sink = createSearchIndexerSink()!;

    respondWith = 500;
    await fire(sink);
    await waitFor(() => posts().length === 1, "rejected post");

    // The indexer rejected it, so what it holds is not what we built. The next
    // pass must send it again rather than skip on the strength of what it meant
    // to ship.
    respondWith = 200;
    await fire(sink);
    await waitFor(() => posts().length === 2, "retry after failure");

    // And once it lands, the skip resumes.
    await fire(sink);
    await quiet();
    expect(posts()).toHaveLength(2);
  });

  it("re-sends a scope after the workspace is deleted and recreated", async () => {
    const sink = createSearchIndexerSink()!;
    await fire(sink);
    await waitFor(() => posts().length === 1, "first post");

    await sink.handle(workspaceEvent("workspace.deleted", "workspace"));
    await waitFor(() => posts().length === 2, "scope cleared on delete");

    // Same id, same contents: without clearing the remembered fingerprint the
    // restored workspace would never be shipped again.
    await fire(sink);
    await waitFor(() => posts().length === 3, "re-send after recreate");
  });
});
