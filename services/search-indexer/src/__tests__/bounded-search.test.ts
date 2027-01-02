/**
 * One search must not be able to hold the indexer. The production wedge: a search filtered
 * to one session holding 75k messages, with common words and a prefix last term
 * (shape: `user asked "Which build should 9.9.99 run for"`). SQLite drove the session filter from
 * its index and re-ran the whole MATCH, prefix expansion included, once per row of the
 * session, on the server's only thread, so indexing and every other caller queued behind it.
 *
 * The fixture has the same shape at test size: one big session among many small ones, all
 * written in a small vocabulary of common words, so every term matches a large share of the
 * index. On the old plan the session search here takes tens of seconds; on the fixed plan,
 * tens of milliseconds.
 */
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SearchIndexerConfig } from "../config.js";
import { ensureSchema, openDatabase, type Database } from "../db.js";
import { SearchAbandonedError, SearchBusyError, SearchRunner, SearchTimeoutError } from "../search-runner.js";
import { createServer, runSearchPass, toFtsQuery, type SearchRequest } from "../server.js";

// Counts every process the runner forks, in the parent: a child killed before it boots
// never runs a line of its own, so it cannot count itself.
const forks = vi.hoisted(() => ({ count: 0, children: [] as ChildProcess[] }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    fork: (...args: Parameters<typeof actual.fork>) => {
      forks.count += 1;
      const child = actual.fork(...args);
      forks.children.push(child);
      return child;
    },
  };
});

const here = path.dirname(fileURLToPath(import.meta.url));
const SPINNING_ENTRY = path.join(here, "fixtures", "spinning-search-process.ts");
const BIG_SESSION = "agent:main:aa:big-session";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  // Last registered, first run (the package targets ES2022, so no toReversed()).
  let cleanup = cleanups.pop();
  while (cleanup) {
    await cleanup();
    cleanup = cleanups.pop();
  }
});

function tempDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-indexer-bounded-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const WORDS = (
  "the a for user asked which build should run note pass release version " +
  "agent session message search index query build test run check fix merge main branch deploy gateway " +
  "is it to of and in on that this with from by at be we you they not have has had do does done"
).split(" ");

/** One big session among many small ones, in common words only. Deterministic. */
function seedWedgeShape(db: Database, total: number, inBigSession: number): void {
  let seed = 1;
  const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const text = (n: number): string =>
    Array.from({ length: n }, () =>
      rnd() < 0.08 ? `9.9.${Math.floor(rnd() * 90)}` : WORDS[Math.floor(rnd() * WORDS.length)],
    ).join(" ");
  const insert = db.prepare(`INSERT INTO search_documents
    (doc_id, type, source_id, scope_key, title, body, session_key, session_title, lineage, seq, chunk_no,
     tags, created_at, updated_at, updated_at_ts, content_hash, indexed_at, status)
    VALUES (?, 'session_message', ?, ?, ?, ?, ?, 'chat', 'l', ?, 0, '["session_message"]', '', '', ?, 'h', '', 'indexed')`);
  db.exec("BEGIN");
  for (let i = 0; i < total; i++) {
    const sessionKey = i < inBigSession ? BIG_SESSION : `agent:main:aa:s${i % 500}`;
    const id = `${sessionKey}#${i}`;
    insert.run(id, id, `session:${sessionKey}`, `user #${i}`, text(60), sessionKey, i, i);
  }
  db.exec("COMMIT");
}

function config(root: string): SearchIndexerConfig {
  return {
    port: 0,
    apiKey: "",
    dbPath: path.join(root, "search.db"),
    gatewayUrl: "http://gateway:18789",
    gatewayApiKeyFile: path.join(root, "history-read.token"),
    gatewayRequestTimeoutMs: 1_000,
    sessionPaceMs: 0,
    playerOneConfigPath: path.join(root, "1p.json"),
    playerOneStateDir: path.join(root, "state"),
    playerOneConfigHome: path.join(root, "config-home"),
    pluginDbPath: path.join(root, "missing-plugin.db"),
    workspaceBasePath: path.join(root, "workspaces"),
    homeDir: path.join(root, "home"),
    logLevel: "error",
    reindexIntervalMs: 0,
    fullSweepRetryDelayMs: 0,
  };
}

async function startServer(params: {
  seed?: (db: Database) => void;
  runner?: (dbPath: string) => SearchRunner;
}): Promise<{ url: string; db: Database }> {
  const root = tempDir();
  const cfg = config(root);
  const db = openDatabase(cfg.dbPath);
  ensureSchema(db);
  params.seed?.(db);
  const searchRunner = params.runner?.(cfg.dbPath);
  const server = createServer({ config: cfg, db, gatewayReader: {} as never, searchRunner });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    searchRunner?.close();
    await new Promise<void>((resolve) => (server as http.Server).close(() => resolve()));
    db.close();
  });
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, db };
}

async function postSearch(
  url: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown>; ms: number }> {
  const started = performance.now();
  const res = await fetch(`${url}/search`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json, ms: performance.now() - started };
}

// Made-up queries in the production triggers' shape (a quoted phrase ending in a short
// prefix-expanded word, a dotted version, 9-11 common words), each with the session filter.
const TRIGGERS = [
  { q: 'user asked "Which build should 9.9.99 run for"', type: "session_message" },
  { q: "9.9.99 run for merge check pass main branch note" },
];

describe("session-scoped search on a big session", () => {
  it("answers queries of the production triggers' shape fast, inside the session only", async () => {
    const { url } = await startServer({ seed: (db) => seedWedgeShape(db, 8_000, 4_000) });
    for (const trigger of TRIGGERS) {
      const { status, json, ms } = await postSearch(url, {
        ...trigger,
        filter: `session_key = "${BIG_SESSION}"`,
        limit: 8,
      });
      expect(status).toBe(200);
      const hits = json.hits as Array<{ session_key: string }>;
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.every((hit) => hit.session_key === BIG_SESSION)).toBe(true);
      // The old plan took tens of seconds here; the fixed one takes tens of milliseconds.
      expect(ms).toBeLessThan(1_500);
    }
  }, 120_000);
});

describe("any-word fallback cap", () => {
  it("drops short tokens, bare numbers and repeats, and keeps at most eight terms", () => {
    expect(toFtsQuery("9.9.99 run for merge check pass main branch note", true)).toBe(
      '"run" OR "for" OR "merge" OR "check" OR "pass" OR "main" OR "branch" OR "note"*',
    );
    expect(toFtsQuery("a b c d e f g h i j k l m n o p q r s t u v w x y z alpha beta", true)).toBe(
      '"alpha" OR "beta"*',
    );
    expect(toFtsQuery("one two three four five six seven eight nine ten", true).split(" OR ")).toHaveLength(8);
    expect(toFtsQuery("wait wait wait", true)).toBe("");
  });

  it("falls back to the one word left when the query had several", () => {
    expect(toFtsQuery("9.9.99 wedged", true)).toBe('"wedged"*');
    expect(toFtsQuery("db lock", true)).toBe('"lock"*');
  });

  it("keeps the strict form unchanged", () => {
    expect(toFtsQuery("9.9.99 run for")).toBe('"9" "9" "99" "run" "for"*');
  });

  it("runs no type-only match when nothing is left to OR", async () => {
    const { url } = await startServer({ seed: (db) => seedWedgeShape(db, 200, 100) });
    // No strict hit, and nothing long enough for the any-word form: no fallback runs,
    // and it must never fall back to `tags:session_message` alone (the whole session).
    const { status, json } = await postSearch(url, {
      q: "9.9.99 zz",
      type: "session_message",
      filter: `session_key = "${BIG_SESSION}"`,
      limit: 8,
    });
    expect(status).toBe(200);
    expect(json.hits).toEqual([]);
  });
});

describe("search runner", () => {
  const request = (query: string): SearchRequest => ({ query, limit: 8, offset: 0 });

  it("kills a runaway search at its deadline and keeps serving others", async () => {
    const pidFile = path.join(tempDir(), "spin.pid");
    process.env.SPIN_PID_FILE = pidFile;
    cleanups.push(() => {
      delete process.env.SPIN_PID_FILE;
    });
    const runner = new SearchRunner({
      dbPath: "unused",
      timeoutMs: 1_500,
      processes: 2,
      maxQueued: 8,
      entry: SPINNING_ENTRY,
    });
    cleanups.push(() => runner.close());

    const started = performance.now();
    const spinning = runner.run(request("spin")).catch((error: unknown) => error);
    // The other process keeps answering while one spins.
    await expect(runner.run(request("hello"))).resolves.toContain('"hello"');
    const error = await spinning;
    expect(error).toBeInstanceOf(SearchTimeoutError);
    expect(performance.now() - started).toBeLessThan(5_000);

    // The spinning process is really gone, not just abandoned with its CPU.
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);

    // A fresh process takes the next search.
    await expect(runner.run(request("after"))).resolves.toContain('"after"');
  }, 20_000);

  it("refuses past the queue cap, and settles a queued search by its deadline", async () => {
    const pidFile = path.join(tempDir(), "spin.pid");
    process.env.SPIN_PID_FILE = pidFile;
    cleanups.push(() => {
      delete process.env.SPIN_PID_FILE;
    });
    const runner = new SearchRunner({
      dbPath: "unused",
      timeoutMs: 2_000,
      processes: 1,
      maxQueued: 1,
      entry: SPINNING_ENTRY,
    });
    cleanups.push(() => runner.close());
    const first = runner.run(request("spin")).catch((error: unknown) => error);
    // Once the spinning search holds the only process, the next one waits in the queue.
    await expect.poll(() => fs.existsSync(pidFile), { timeout: 1_500 }).toBe(true);
    const queuedAt = performance.now();
    const queued = runner.run(request("hello")).catch((error: unknown) => error);
    await expect(runner.run(request("third"))).rejects.toBeInstanceOf(SearchBusyError);
    expect(await first).toBeInstanceOf(SearchTimeoutError);
    // The queued search is served by the replacement if it boots in time, or expires in
    // the queue at its own deadline; either way it is settled, never left hanging.
    const outcome = await queued;
    expect(outcome instanceof SearchTimeoutError || outcome === JSON.stringify({ hits: [], query: "hello" })).toBe(
      true,
    );
    expect(performance.now() - queuedAt).toBeLessThan(2_500);
  }, 20_000);

  it("drops a waiting search and ends a running one when their callers go", async () => {
    const pidFile = path.join(tempDir(), "spin.pid");
    process.env.SPIN_PID_FILE = pidFile;
    cleanups.push(() => {
      delete process.env.SPIN_PID_FILE;
    });
    const runner = new SearchRunner({
      dbPath: "unused",
      timeoutMs: 15_000,
      processes: 1,
      maxQueued: 8,
      entry: SPINNING_ENTRY,
    });
    cleanups.push(() => runner.close());
    const runningCaller = new AbortController();
    const waitingCaller = new AbortController();
    const running = runner.run(request("spin"), runningCaller.signal).catch((error: unknown) => error);
    await expect.poll(() => fs.existsSync(pidFile), { timeout: 5_000 }).toBe(true);
    const waiting = runner.run(request("waiting"), waitingCaller.signal).catch((error: unknown) => error);
    const live = runner.run(request("live"));

    waitingCaller.abort();
    expect(await waiting).toBeInstanceOf(SearchAbandonedError);
    runningCaller.abort();
    expect(await running).toBeInstanceOf(SearchAbandonedError);
    // The caller still there is served, long before the abandoned search's own deadline.
    await expect(live).resolves.toContain('"live"');
    await expect(runner.run(request("late"), AbortSignal.abort())).rejects.toBeInstanceOf(SearchAbandonedError);
  }, 20_000);

  it("passes a failing search back as an error and keeps the process", async () => {
    const runner = new SearchRunner({
      dbPath: "unused",
      timeoutMs: 5_000,
      processes: 1,
      maxQueued: 8,
      entry: SPINNING_ENTRY,
    });
    cleanups.push(() => runner.close());
    await expect(runner.run(request("throw"))).rejects.toThrow("no such column");
    await expect(runner.run(request("ok"))).resolves.toContain('"ok"');
  }, 20_000);
});

describe("search runner process churn", () => {
  const request = (query: string): SearchRequest => ({ query, limit: 8, offset: 0 });

  it("respawns once after a timeout, never killing a booting process for searches that expire in the queue", async () => {
    forks.count = 0;
    const runner = new SearchRunner({
      dbPath: "unused",
      timeoutMs: 1_000,
      processes: 1,
      maxQueued: 16,
      entry: SPINNING_ENTRY,
    });
    cleanups.push(() => runner.close());
    const results: Array<Promise<unknown>> = [runner.run(request("spin")).catch((error: unknown) => error)];
    // Six searches arriving 30 ms apart behind the spinning one: each runs out of time
    // just after the one before it, right while a replacement process would be booting.
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      results.push(runner.run(request(`q${i}`)).catch((error: unknown) => error));
    }
    const settled = await Promise.all(results);
    // The first process and one replacement: no fork-and-kill chain.
    expect(forks.count).toBeLessThanOrEqual(2);
    expect(settled[0]).toBeInstanceOf(SearchTimeoutError);
    await expect(runner.run(request("after"))).resolves.toContain('"after"');
    expect(forks.count).toBeLessThanOrEqual(2);
  }, 20_000);

  it("does not hand a queued search that is about to expire to a replacement process", async () => {
    forks.count = 0;
    const pidFile = path.join(tempDir(), "spin.pid");
    process.env.SPIN_PID_FILE = pidFile;
    cleanups.push(() => {
      delete process.env.SPIN_PID_FILE;
    });
    let now = 1_000;
    const runner = new SearchRunner({
      dbPath: "unused",
      timeoutMs: 1_000,
      minRemainingMs: 250,
      now: () => now,
      processes: 1,
      maxQueued: 8,
      entry: SPINNING_ENTRY,
    });
    cleanups.push(() => runner.close());

    const stuckCaller = new AbortController();
    const stuck = runner.run(request("spin"), stuckCaller.signal).catch((error: unknown) => error);
    await expect.poll(() => fs.existsSync(pidFile), { timeout: 5_000 }).toBe(true);

    // Force the queued search's remaining budget below minRemainingMs before the
    // replacement process becomes ready, without depending on wall-clock timing.
    const expiring = runner.run(request("spin")).catch((error: unknown) => error);
    now += 950;
    const fresh = runner.run(request("fresh"));

    stuckCaller.abort();
    expect(await stuck).toBeInstanceOf(SearchAbandonedError);

    const expiringError = await expiring;
    expect(expiringError).toBeInstanceOf(SearchTimeoutError);
    expect((expiringError as Error).message).toContain("waited");
    await expect(fresh).resolves.toContain('"fresh"');
    expect(forks.count).toBe(2);
  }, 20_000);

  it("settles a search whose process dropped its channel before exiting", async () => {
    const pidFile = path.join(tempDir(), "lost.pid");
    process.env.SPIN_PID_FILE = pidFile;
    cleanups.push(() => {
      delete process.env.SPIN_PID_FILE;
    });
    const runner = new SearchRunner({
      dbPath: "unused",
      timeoutMs: 2_000,
      processes: 1,
      maxQueued: 16,
      entry: SPINNING_ENTRY,
    });
    cleanups.push(() => runner.close());
    const started = performance.now();
    const lost = runner.run(request("disconnect-spin")).catch((error: unknown) => error);
    // The search is in flight and its process has dropped the channel (it spins, alive).
    await expect.poll(() => fs.existsSync(pidFile), { timeout: 1_500 }).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Another search arriving now must not leave the first one unsettled.
    const next = runner.run(request("hello")).catch((error: unknown) => error);
    const outcome = await Promise.race([lost, new Promise((resolve) => setTimeout(() => resolve("hung"), 4_000))]);
    // Settled as lost, well before its own deadline would have fired.
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome).not.toBeInstanceOf(SearchTimeoutError);
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(await next).toBe(JSON.stringify({ hits: [], query: "hello" }));
  }, 20_000);

  it("backs off respawning a process that dies while booting", async () => {
    forks.count = 0;
    process.env.SPIN_EXIT_ON_START = "1";
    cleanups.push(() => {
      delete process.env.SPIN_EXIT_ON_START;
    });
    const runner = new SearchRunner({
      dbPath: "unused",
      timeoutMs: 1_500,
      processes: 1,
      maxQueued: 16,
      entry: SPINNING_ENTRY,
    });
    cleanups.push(() => runner.close());
    const results = Array.from({ length: 10 }, (_, i) => runner.run(request(`q${i}`)).catch((error: unknown) => error));
    const settled = await Promise.all(results);
    // 200, 400, 800 ms apart: about four starts in 1.5 s, not one per search or a tight loop.
    expect(forks.count).toBeLessThanOrEqual(5);
    expect(settled.every((error) => error instanceof SearchTimeoutError)).toBe(true);
  }, 20_000);
});

describe("server with a search runner", () => {
  it("answers 504 for a runaway search while status and other searches keep answering", async () => {
    const { url } = await startServer({
      runner: (dbPath) =>
        new SearchRunner({ dbPath, timeoutMs: 1_500, processes: 2, maxQueued: 8, entry: SPINNING_ENTRY }),
    });
    const spinning = postSearch(url, { q: "spin" });
    const status = await fetch(`${url}/admin/status`);
    expect(status.status).toBe(200);
    expect((await postSearch(url, { q: "hello" })).status).toBe(200);
    const slow = await spinning;
    expect(slow.status).toBe(504);
    expect(slow.json).toEqual({ ok: false, error: "search_timeout" });
  }, 20_000);

  it("frees the search process when a caller closes its request", async () => {
    const pidFile = path.join(tempDir(), "spin.pid");
    process.env.SPIN_PID_FILE = pidFile;
    cleanups.push(() => {
      delete process.env.SPIN_PID_FILE;
    });
    const { url } = await startServer({
      runner: (dbPath) =>
        new SearchRunner({ dbPath, timeoutMs: 15_000, processes: 1, maxQueued: 8, entry: SPINNING_ENTRY }),
    });
    const caller = new AbortController();
    const abandoned = fetch(`${url}/search?q=spin`, { signal: caller.signal }).catch((error: unknown) => error);
    await expect.poll(() => fs.existsSync(pidFile), { timeout: 5_000 }).toBe(true);
    caller.abort();
    await abandoned;
    const next = await postSearch(url, { q: "hello" });
    expect(next.status).toBe(200);
    expect(next.ms).toBeLessThan(8_000);
  }, 20_000);

  it("runs real searches in the search process, against the live index", async () => {
    const { url } = await startServer({
      seed: (db) => seedWedgeShape(db, 2_000, 1_000),
      runner: (dbPath) => new SearchRunner({ dbPath, timeoutMs: 10_000, processes: 1, maxQueued: 8 }),
    });
    const { status, json } = await postSearch(url, {
      ...TRIGGERS[0],
      filter: `session_key = "${BIG_SESSION}"`,
      limit: 8,
    });
    expect(status).toBe(200);
    const hits = json.hits as Array<{ session_key: string }>;
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((hit) => hit.session_key === BIG_SESSION)).toBe(true);
  }, 30_000);

  it("answers 500 for an unreadable body and keeps serving", async () => {
    const { url } = await startServer({});
    const bad = await fetch(`${url}/search`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(bad.status).toBe(500);
    expect((await postSearch(url, { q: "anything" })).status).toBe(200);
  });

  it("keeps first-pass hits with partial:true when the second pass times out, replacing the process once", async () => {
    forks.count = 0;
    const pidFile = path.join(tempDir(), "fallback-spin.pid");
    process.env.SPIN_PID_FILE = pidFile;
    cleanups.push(() => {
      delete process.env.SPIN_PID_FILE;
    });
    const { url } = await startServer({
      runner: (dbPath) =>
        new SearchRunner({ dbPath, timeoutMs: 1_500, processes: 1, maxQueued: 8, entry: SPINNING_ENTRY }),
    });
    const { status, json } = await postSearch(url, { q: "fallback-spin" });
    expect(status).toBe(200);
    expect(json.hits).toEqual([{ id: "pass1-hit" }]);
    expect(json.partial).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);
    // Initial process plus one replacement: no respawn churn.
    expect(forks.count).toBe(2);
    const next = await postSearch(url, { q: "hello" });
    expect(next.status).toBe(200);
    expect(next.json.partial).toBeUndefined();
    expect(forks.count).toBe(2);
  }, 20_000);

  it("returns the full second-pass result without partial when the second pass finishes in time", async () => {
    forks.count = 0;
    const { url } = await startServer({
      runner: (dbPath) =>
        new SearchRunner({ dbPath, timeoutMs: 5_000, processes: 1, maxQueued: 8, entry: SPINNING_ENTRY }),
    });
    const { status, json } = await postSearch(url, { q: "fallback-fast" });
    expect(status).toBe(200);
    expect(json.hits).toEqual([{ id: "pass1-hit" }, { id: "pass2-hit" }]);
    expect(json.partial).toBeUndefined();
    expect(forks.count).toBe(1);
  }, 20_000);

  it("ignores a late first-pass message from a killed process or stale job id", async () => {
    forks.children.length = 0;
    const pidFile = path.join(tempDir(), "late-fallback.pid");
    process.env.SPIN_PID_FILE = pidFile;
    cleanups.push(() => {
      delete process.env.SPIN_PID_FILE;
    });
    const runner = new SearchRunner({
      dbPath: "unused",
      timeoutMs: 1_500,
      processes: 1,
      maxQueued: 8,
      entry: SPINNING_ENTRY,
    });
    cleanups.push(() => runner.close());

    const first = runner.run({ query: "spin", limit: 8, offset: 0 }).catch((error: unknown) => error);
    await expect.poll(() => fs.existsSync(pidFile), { timeout: 5_000 }).toBe(true);
    const firstPid = Number(fs.readFileSync(pidFile, "utf8"));
    const killedChild = forks.children[0];
    if (!killedChild) {
      throw new Error("expected first child process");
    }
    expect(await first).toBeInstanceOf(SearchTimeoutError);

    // Next search starts on the replacement process with no fallback of its own.
    fs.unlinkSync(pidFile);
    const second = runner.run({ query: "spin", limit: 8, offset: 0 }).catch((error: unknown) => error);
    await expect.poll(() => fs.existsSync(pidFile), { timeout: 5_000 }).toBe(true);
    expect(Number(fs.readFileSync(pidFile, "utf8"))).not.toBe(firstPid);

    // Late fallback emitted on the killed child (even matching the new job's id) must be ignored.
    const leaked = JSON.stringify({ hits: [{ id: "leaked-hit" }], query: "spin", partial: true });
    killedChild.emit("message", { id: 1, fallback: leaked });
    killedChild.emit("message", { id: 2, fallback: leaked });
    expect(await second).toBeInstanceOf(SearchTimeoutError);

    // A stale job id sent by the live child must also be ignored.
    const stale = runner.run({ query: "stale-fallback-spin", limit: 8, offset: 0 }).catch((error: unknown) => error);
    expect(await stale).toBeInstanceOf(SearchTimeoutError);
  }, 30_000);

  it("defers the OR pass with a partial fallback only when pass 1 found hits, and keeps pass 2 clean when it finishes", async () => {
    const { url, db } = await startServer({
      seed: (seeded) => {
        const insert = seeded.prepare(`INSERT INTO search_documents
          (doc_id, type, source_id, scope_key, title, body, session_key, session_title, lineage, seq, chunk_no,
           tags, created_at, updated_at, updated_at_ts, content_hash, indexed_at, status)
          VALUES (?, 'session_message', ?, ?, 'chat', ?, ?, 'chat', 'l', ?, 0, '["session_message"]', '', '', ?, 'h', '', 'indexed')`);
        seeded.exec("BEGIN");
        insert.run("m0", "m0", `session:${BIG_SESSION}`, "quasar deploy alpha", BIG_SESSION, 0, 100);
        insert.run("m1", "m1", `session:${BIG_SESSION}`, "deploy beta", BIG_SESSION, 1, 101);
        insert.run("m2", "m2", `session:${BIG_SESSION}`, "deploy gamma", BIG_SESSION, 2, 102);
        seeded.exec("COMMIT");
      },
      runner: (dbPath) => new SearchRunner({ dbPath, timeoutMs: 10_000, processes: 1, maxQueued: 8 }),
    });

    // Pass 1 has 1 strict hit (< limit 8): emits partial fallbackBody while keeping body clean.
    const withHits = runSearchPass(
      db,
      { query: "quasar deploy", filterParam: `session_key = "${BIG_SESSION}"`, limit: 8, offset: 0 },
      "first",
    );
    expect(withHits.fallbackBody).toBeDefined();
    const fallbackJson = JSON.parse(withHits.fallbackBody ?? "{}") as { hits: Array<{ id: string }>; partial?: boolean };
    expect(fallbackJson.hits.map((h) => h.id)).toEqual(["m0"]);
    expect(fallbackJson.partial).toBe(true);
    const cleanFirst = JSON.parse(withHits.body) as { partial?: boolean };
    expect(cleanFirst.partial).toBeUndefined();

    // Pass 1 has 0 strict hits: never emits a fallbackBody, so a pass-2 timeout returns 504 instead of [].
    const withoutHits = runSearchPass(
      db,
      { query: "quasar nonexistent", filterParam: `session_key = "${BIG_SESSION}"`, limit: 8, offset: 0 },
      "first",
    );
    expect(withoutHits.fallbackBody).toBeUndefined();

    // Through the live search process, when pass 2 finishes in time, hits expand and partial is absent.
    const expanded = await postSearch(url, {
      q: "quasar deploy",
      filter: `session_key = "${BIG_SESSION}"`,
      limit: 8,
    });
    expect(expanded.status).toBe(200);
    expect((expanded.json.hits as Array<{ id: string }>).length).toBe(3);
    expect(expanded.json.partial).toBeUndefined();

    // When pass 2 finishes in time and finds no additional rows, pass 1's clean body (no partial) is returned.
    const unchanged = await postSearch(url, {
      q: "quasar alpha",
      filter: `session_key = "${BIG_SESSION}"`,
      limit: 8,
    });
    expect(unchanged.status).toBe(200);
    expect((unchanged.json.hits as Array<{ id: string }>).map((h) => h.id)).toEqual(["m0"]);
    expect(unchanged.json.partial).toBeUndefined();

    // Pass 2 reuses cached first-pass vectorHits instead of scanning search_vectors a second time.
    const cachedVectors = [{ id: "vec-from-pass1", vector_score: 0.9 }];
    const withCachedVectors = runSearchPass(
      db,
      {
        query: "quasar deploy",
        filterParam: `session_key = "${BIG_SESSION}"`,
        limit: 8,
        offset: 0,
        vector: { model: "m", values: [1, 0], limit: 2 },
      },
      "or",
      cachedVectors,
    );
    const parsedVectors = JSON.parse(withCachedVectors.body) as { vectorHits?: Array<{ id: string }> };
    expect(parsedVectors.vectorHits).toEqual(cachedVectors);
  }, 30_000);
});
