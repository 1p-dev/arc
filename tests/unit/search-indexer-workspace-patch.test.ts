import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import type { DomainEvent, DomainEventSink } from "../../easyclaw/src/infra/domain-events/types.js";

// The per-file delta (#535). Before this, one changed file in a 2,350-file workspace
// rebuilt, serialised and posted all 2,350 documents to /ingest/replace, whose
// absence-is-deletion contract made a partial post impossible. The sink now keeps
// what it shipped per file and posts only the difference to /ingest/patch, with
// deletes explicit; it falls back to a whole-scope replace whenever it cannot vouch
// for the indexer's copy: no state yet, a workspace-level change (name, slug,
// description reach every document body), a scope count that disagrees with the
// crawl, or a full-reindex generation bump.
//
// Harness as in search-indexer-scope-skip.test.ts: the real sink against a real
// HTTP server, debounce 0 through the environment, condition polls rather than
// tick counts. The fake indexer keeps a per-scope id set so it can answer the
// scopeCount the plugin compares against its crawl.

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

type Doc = { id: string; workspace_path?: string };
type Replace = { kind: "replace"; scopeKey: string; documents: Doc[] };
type Delta = { kind: "delta"; scopeKey: string; upserts: Doc[]; deletes: string[] };
type Post = Replace | Delta;

let server: http.Server;
let posts: Post[] = [];
let respondWith = 200;
let deltaRespondWith = 200;
/** When set, the fake indexer answers this scopeCount instead of its own count. */
let scopeCountOverride: number | null = null;
let root = "";
let wsId = "";
let testIndex = 0;
const warnings: string[] = [];
const infos: string[] = [];
// The fake indexer's view of each scope: replace resets it, delta edits it.
const indexed = new Map<string, Set<string>>();

function scopeKey(): string {
  return `workspace_files:${wsId}`;
}
function mine(): Post[] {
  return posts.filter((p) => p.scopeKey === scopeKey());
}
function replaces(): Replace[] {
  return mine().filter((p): p is Replace => p.kind === "replace");
}
function deltas(): Delta[] {
  return mine().filter((p): p is Delta => p.kind === "delta");
}
function docId(relativePath: string): string {
  return `workspace_file:${wsId}:${relativePath}`;
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const payload = JSON.parse(body || "{}") as Record<string, unknown>;
      const key = String(payload.scopeKey ?? "");
      if (req.url?.startsWith("/ingest/replace")) {
        const documents = (payload.documents as Doc[] | undefined) ?? [];
        posts.push({ kind: "replace", scopeKey: key, documents });
        indexed.set(key, new Set(documents.map((d) => d.id)));
        res.writeHead(respondWith, { "content-type": "application/json" });
        res.end(JSON.stringify(respondWith === 200 ? { ok: true, indexed: documents.length, deleted: 0 } : { error: "boom" }));
        return;
      }
      if (req.url?.startsWith("/ingest/patch")) {
        const upserts = (payload.upserts as Doc[] | undefined) ?? [];
        const deletes = (payload.deletes as string[] | undefined) ?? [];
        posts.push({ kind: "delta", scopeKey: key, upserts, deletes });
        if (deltaRespondWith !== 200) {
          res.writeHead(deltaRespondWith, { "content-type": "application/json" });
          res.end(deltaRespondWith === 404 ? "not found" : JSON.stringify({ error: "boom" }));
          return;
        }
        const set = indexed.get(key) ?? new Set<string>();
        for (const d of upserts) set.add(d.id);
        for (const id of deletes) set.delete(id);
        indexed.set(key, set);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          scopeKey: key,
          indexed: upserts.length,
          deleted: deletes.length,
          scopeCount: scopeCountOverride ?? set.size,
        }));
        return;
      }
      res.writeHead(404);
      res.end();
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

const logger = {
  info: (message: string) => { infos.push(message); },
  warn: (message: string) => { warnings.push(message); },
  error: (message: string) => { warnings.push(message); },
  debug: () => {},
} as unknown as Parameters<typeof createSearchIndexerSink>[0];

function writeFile(relative: string, contents: string, mtimeMs = 1_700_000_000_000): void {
  const abs = path.join(root, relative);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
  fs.utimesSync(abs, new Date(mtimeMs), new Date(mtimeMs));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

/** Drive the sink to its steady state: one whole-scope replace, then quiet. */
async function settle(sink: DomainEventSink): Promise<void> {
  await fire(sink);
  await waitFor(() => replaces().length === 1, "initial whole-scope replace");
  await fire(sink);
  await quiet();
  expect(mine()).toHaveLength(1);
}

beforeEach(() => {
  posts = [];
  respondWith = 200;
  deltaRespondWith = 200;
  scopeCountOverride = null;
  warnings.length = 0;
  infos.length = 0;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ws-delta-"));
  wsId = `ws-${++testIndex}`;
  workspace = { id: wsId, localPath: root, name: "Alpha", slug: "alpha", description: "first" };
  writeFile("notes.md", "hello");
  writeFile("docs/guide.md", "guide");
  writeFile("src/app.ts", "code");
});

afterEach(async () => {
  await quiet();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("search indexer workspace per-file delta", () => {
  it("ships the whole scope first, then exactly the one changed file as a delta", async () => {
    const sink = createSearchIndexerSink(logger)!;
    await settle(sink);
    expect(replaces()[0]?.documents).toHaveLength(3);

    writeFile("docs/guide.md", "guide, revised", 1_700_000_900_000);
    await fire(sink);
    await waitFor(() => deltas().length === 1, "delta after one edit");

    // The headline of #535: one file changed, ONE document on the wire.
    const delta = deltas()[0]!;
    expect(delta.upserts.map((d) => d.id)).toEqual([docId("docs/guide.md")]);
    expect(delta.deletes).toEqual([]);
    expect(replaces()).toHaveLength(1);

    // And the delta is now the shipped truth: the next event over an unchanged tree is silent.
    await fire(sink);
    await quiet();
    expect(mine()).toHaveLength(2);
  });

  it("ships a new file as one upsert and a removed file as one explicit delete", async () => {
    const sink = createSearchIndexerSink(logger)!;
    await settle(sink);

    writeFile("docs/extra.md", "more", 1_700_000_100_000);
    await fire(sink);
    await waitFor(() => deltas().length === 1, "delta after add");
    expect(deltas()[0]).toMatchObject({ upserts: [expect.objectContaining({ id: docId("docs/extra.md") })], deletes: [] });

    fs.rmSync(path.join(root, "src/app.ts"));
    await fire(sink);
    await waitFor(() => deltas().length === 2, "delta after remove");
    expect(deltas()[1]).toMatchObject({ upserts: [], deletes: [docId("src/app.ts")] });
    expect(replaces()).toHaveLength(1);
  });

  it("re-ships the whole scope when the workspace itself changes, because every body carries it", async () => {
    const sink = createSearchIndexerSink(logger)!;
    await settle(sink);

    workspace = { ...workspace!, name: "Alpha Renamed" };
    await fire(sink);
    await waitFor(() => replaces().length === 2, "whole-scope replace after rename");
    expect(replaces()[1]?.documents).toHaveLength(3);
    expect(deltas()).toHaveLength(0);
  });

  it("re-asserts the whole scope at once when the indexer's count disagrees with the crawl", async () => {
    const sink = createSearchIndexerSink(logger)!;
    await settle(sink);

    // The indexer lost a row it should have (a restart mid-write, a race with its own
    // reconcile). The delta lands, its scopeCount says 2 where the crawl found 3, and the
    // sink does not wait an hour for the reconcile: it re-asserts the scope now.
    scopeCountOverride = 2;
    writeFile("notes.md", "edited", 1_700_000_900_000);
    await fire(sink);
    await waitFor(() => deltas().length === 1 && replaces().length === 2, "delta then whole-scope replace");
    expect(replaces()[1]?.documents).toHaveLength(3);
    expect(warnings.some((w) => w.includes("scope count") && w.includes(wsId))).toBe(true);

    // Once the re-assert has landed, the shipped state is the crawl again: quiet.
    scopeCountOverride = null;
    await fire(sink);
    await quiet();
    expect(mine()).toHaveLength(3);
  });

  it("does not record a delta whose post failed, and re-sends it next pass", async () => {
    const sink = createSearchIndexerSink(logger)!;
    await settle(sink);

    deltaRespondWith = 500;
    writeFile("notes.md", "edited", 1_700_000_900_000);
    await fire(sink);
    await waitFor(() => deltas().length === 1, "rejected delta");

    deltaRespondWith = 200;
    await fire(sink);
    await waitFor(() => deltas().length === 2, "re-sent delta");
    expect(deltas()[1]?.upserts.map((d) => d.id)).toEqual([docId("notes.md")]);

    await fire(sink);
    await quiet();
    expect(deltas()).toHaveLength(2);
  });

  it("says what covers it when the indexer does not know the verb yet, and keeps retrying", async () => {
    const sink = createSearchIndexerSink(logger)!;
    await settle(sink);

    // An older indexer image (tenants roll it separately, :latest): 404. No compat
    // fallback -- its own hourly reconcile keeps the index current -- but the log line
    // must tell the reader that, not send them chasing a fault that heals itself.
    deltaRespondWith = 404;
    writeFile("notes.md", "edited", 1_700_000_900_000);
    await fire(sink);
    await waitFor(() => deltas().length === 1, "delta against an old indexer");
    await waitFor(() => warnings.some((w) => w.includes("does not support /ingest/patch")), "explanatory warning");
    expect(warnings.find((w) => w.includes("does not support /ingest/patch"))).toContain("reconcile");
    expect(replaces()).toHaveLength(1);

    deltaRespondWith = 200;
    await fire(sink);
    await waitFor(() => deltas().length === 2, "retry once the verb exists");
  });

  it("forgets its per-file state when a full reindex is triggered, and re-ships the whole scope", async () => {
    const sink = createSearchIndexerSink(logger)!;
    await settle(sink);
    const { triggerSearchIndexerFullReindex } = await import("../../easyclaw/src/search/search-indexer.js");
    // The fake indexer has no /admin/reindex/full; the trigger's own request fails, which is
    // fine -- the generation bump happens before the request and is what we are testing.
    await triggerSearchIndexerFullReindex().catch(() => undefined);

    writeFile("notes.md", "edited", 1_700_000_900_000);
    await fire(sink);
    await waitFor(() => replaces().length === 2, "whole-scope replace after the generation bump");
    expect(deltas()).toHaveLength(0);
  });

  it("reports what it shipped on the timing line", async () => {
    const sink = createSearchIndexerSink(logger)!;
    await settle(sink);
    writeFile("notes.md", "edited", 1_700_000_900_000);
    await fire(sink);
    await waitFor(() => deltas().length === 1, "delta");
    await waitFor(() => infos.some((m) => m.includes(`rebuilt workspace ${wsId}`) && m.includes("mode patch")), "patch timing line");
    const line = infos.find((m) => m.includes(`rebuilt workspace ${wsId}`) && m.includes("mode patch"))!;
    // The prefix the before-picture was measured with stays intact; the delta facts are appended.
    expect(line).toMatch(/rebuilt workspace \S+ \(3 files\) crawl \d+ms build \d+ms ship \d+ms upserts 1 deletes 0 bytes \d+ mode patch/);
  });

  it("does not treat a scope-count disagreement as drift when the crawl hit its cap", async () => {
    // At the cap the crawl is a prefix of the tree, not the tree: two crawlers
    // agreeing on the count is a coincidence of traversal order, not a contract
    // (#544), so a mismatch there must not degrade every flush to a whole-scope
    // replace. The indexer's hourly reconcile is the healer for capped scopes.
    const sink = createSearchIndexerSink(logger)!;
    fs.mkdirSync(path.join(root, "many"), { recursive: true });
    for (let i = 0; i < 5_000; i++) {
      fs.writeFileSync(path.join(root, "many", `f${String(i).padStart(4, "0")}.md`), "x");
    }
    await fire(sink);
    await waitFor(() => replaces().length === 1, "initial whole-scope replace at the cap", 15_000);
    const shippedIds = new Set(replaces()[0]!.documents.map((d) => d.id));
    expect(shippedIds.size).toBe(5_000);
    // Edit a file the crawl shipped, so the change is inside the capped set.
    const shippedPath = replaces()[0]!.documents.find((d) => d.workspace_path?.startsWith("many/"))!.workspace_path!;
    writeFile(shippedPath, "edited", 1_700_000_900_000);

    scopeCountOverride = 1;
    await fire(sink);
    await waitFor(() => deltas().length === 1, "patch at the cap", 15_000);
    await quiet();
    expect(replaces()).toHaveLength(1);
    expect(warnings.some((w) => w.includes("scope count"))).toBe(false);
  });
});
