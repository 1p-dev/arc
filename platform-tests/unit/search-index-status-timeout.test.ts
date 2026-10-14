/**
 * `search.index.status` when the gateway's own probe times out.
 *
 * The 0.3.244 shakedown of tenant-1a2b3c4e (abnormality 16) read
 * `{"ok":false,"error":"search_indexer_timeout: GET /admin/status did not
 * respond within 10000ms"}` at 16:11 and `ok:true` with 50 successful runs at
 * 16:17, while an in-pod fetch of that same URL answered HTTP 200 in
 * 223-728 ms throughout. The indexer was healthy; the gateway was loaded. Every
 * reader of that method -- the admin page, the header count, the
 * `search_index_status` tool -- showed a dead index.
 *
 * So these pin the distinction, at the function and at the RPC: a probe that
 * times out is reported as a probe that timed out, standing on the last reading
 * the indexer actually gave, and only silence longer than
 * LAST_GOOD_STATUS_MAX_AGE_MS (or an answer that is itself an error) is
 * reported as the indexer being down.
 */
import http from "node:http";
import type { Socket } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The read timeout is a module const read at import time, and ten seconds is
// not a test. Hoisted so it is set before the module under test is evaluated,
// and 1000 because `readTimeoutMs` floors the override at a second -- anything
// below it is silently ignored and the suite waits the full default.
const PROBE_TIMEOUT_MS = vi.hoisted(() => {
  process.env.SEARCH_INDEXER_READ_TIMEOUT_MS = "1000";
  return 1_000;
});

import { searchEventsHandlers } from "../../runtime/src/gateway/server-methods/search-events.js";
import {
  LAST_GOOD_STATUS_MAX_AGE_MS,
  clearLastGoodSearchIndexerStatusForTests,
  getSearchIndexerStatus,
} from "../../runtime/src/search/search-indexer.js";

const HEALTHY = {
  ok: true,
  version: "1.4.0",
  indexName: "player-one",
  documents: { total: 1200 },
  runs: { total: 50, successful: 50, failed: 0 },
};

let server: http.Server;
let sockets: Set<Socket>;
let requests: string[];
/** "answer" replies with `reply`; "hang" reads the request and never answers. */
let mode: "answer" | "hang";
let reply: { status: number; body: unknown };
let previousUrl: string | undefined;
let indexerUrl: string;

beforeEach(async () => {
  requests = [];
  sockets = new Set();
  mode = "answer";
  reply = { status: 200, body: HEALTHY };
  server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (mode === "hang") return;
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  indexerUrl = `http://127.0.0.1:${port}`;
  previousUrl = process.env.SEARCH_INDEXER_URL;
  process.env.SEARCH_INDEXER_URL = indexerUrl;
  clearLastGoodSearchIndexerStatusForTests();
});

afterEach(async () => {
  clearLastGoodSearchIndexerStatusForTests();
  if (previousUrl === undefined) delete process.env.SEARCH_INDEXER_URL;
  else process.env.SEARCH_INDEXER_URL = previousUrl;
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Drives the gateway method itself, so the shape pinned is the one a reader gets. */
async function callStatusRpc(): Promise<{ ok: boolean; payload: any }> {
  const handler = searchEventsHandlers["search.index.status"] as (request: any) => Promise<void>;
  const captured: Array<{ ok: boolean; payload: any }> = [];
  await handler({ respond: (ok: boolean, payload: any) => captured.push({ ok, payload }) });
  expect(captured).toHaveLength(1);
  return captured[0];
}

describe("getSearchIndexerStatus when the probe times out", () => {
  // The control for everything below: on the ordinary path nothing is marked,
  // so a `stale` or `probe` in any other case is genuinely this code speaking.
  it("marks nothing when the indexer answers", async () => {
    const fresh = await getSearchIndexerStatus();

    expect(fresh).toMatchObject({ configured: true, ok: true, version: "1.4.0", documents: { total: 1200 } });
    expect(fresh.stale).toBeUndefined();
    expect(fresh.probe).toBeUndefined();
    expect(fresh.probeError).toBeUndefined();
  });

  it("keeps the last reading with its age instead of reporting the indexer down", async () => {
    await getSearchIndexerStatus();
    mode = "hang";

    const stale = await getSearchIndexerStatus();

    // The indexer is still up as far as anything here knows, and the answer
    // says so while being honest that this reading is not a new one.
    expect(stale.ok).toBe(true);
    expect(stale.stale).toBe(true);
    expect(stale.probe).toBe("timeout");
    expect(stale.probeError).toContain(
      `search_indexer_timeout: GET /admin/status did not respond within ${PROBE_TIMEOUT_MS}ms`,
    );
    // The body is the reading the indexer gave, not an empty shell.
    expect(stale.documents).toEqual({ total: 1200 });
    expect(stale.runs).toEqual({ total: 50, successful: 50, failed: 0 });
    expect(stale.version).toBe("1.4.0");
    expect(typeof stale.lastOkAt).toBe("string");
    expect(Number.isFinite(Date.parse(stale.lastOkAt ?? ""))).toBe(true);
    expect(stale.ageMs).toBeGreaterThanOrEqual(0);
    expect(stale.ageMs).toBeLessThan(LAST_GOOD_STATUS_MAX_AGE_MS);
    // `error` keeps meaning "why this is bad", so a stale reading carries none.
    expect(stale.error).toBeUndefined();
    // It really did go and ask again: two requests, the second unanswered.
    expect(requests).toEqual(["GET /admin/status", "GET /admin/status"]);
  });

  it("reports a timeout as a timeout when there is no reading to stand on", async () => {
    mode = "hang";

    const answer = await getSearchIndexerStatus();

    expect(answer).toEqual({
      configured: true,
      ok: false,
      url: indexerUrl,
      error: expect.stringContaining("search_indexer_timeout: GET /admin/status"),
      probe: "timeout",
    });
    expect(answer.stale).toBeUndefined();
  });

  it("stands in only inside the window, and calls it down past it", async () => {
    await getSearchIndexerStatus();
    mode = "hang";
    const seededAt = Date.now();

    const inside = await withNow(seededAt + LAST_GOOD_STATUS_MAX_AGE_MS - 1_000, getSearchIndexerStatus);
    const outside = await withNow(seededAt + LAST_GOOD_STATUS_MAX_AGE_MS + 1_000, getSearchIndexerStatus);

    expect(inside.stale).toBe(true);
    expect(inside.ok).toBe(true);
    // Past the window the silence is the finding, and it is named as a timeout
    // rather than dressed up as an answer the indexer never gave.
    expect(outside.stale).toBeUndefined();
    expect(outside.ok).toBe(false);
    expect(outside.probe).toBe("timeout");
  });

  it("drops what it holds the moment the indexer itself answers with an error", async () => {
    await getSearchIndexerStatus();
    reply = { status: 503, body: { error: "down" } };

    const refused = await getSearchIndexerStatus();

    expect(refused.ok).toBe(false);
    expect(refused.probe).toBe("error");
    expect(refused.error).toContain("503");
    expect(refused.stale).toBeUndefined();

    // And a timeout after that error must not replay the good reading from
    // before it: the indexer has retracted it.
    mode = "hang";
    const after = await getSearchIndexerStatus();

    expect(after.ok).toBe(false);
    expect(after.stale).toBeUndefined();
    expect(after.probe).toBe("timeout");
  });
});

describe("the search.index.status RPC", () => {
  it("answers ok with the stale marking when the probe timed out and a reading is held", async () => {
    await getSearchIndexerStatus();
    mode = "hang";

    const { ok, payload } = await callStatusRpc();

    expect(ok).toBe(true);
    expect(payload).toMatchObject({
      configured: true,
      ok: true,
      stale: true,
      probe: "timeout",
      documents: { total: 1200 },
      runs: { total: 50, successful: 50, failed: 0 },
    });
    expect(payload.error).toBeUndefined();
    expect(typeof payload.ageMs).toBe("number");
    // The watcher line is local and always fresh; it is not part of the replay.
    expect("watchers" in payload).toBe(true);
  });

  it("answers ok:false named as a timeout when no reading is held", async () => {
    mode = "hang";

    const { ok, payload } = await callStatusRpc();

    expect(ok).toBe(true);
    expect(payload.ok).toBe(false);
    expect(payload.probe).toBe("timeout");
    expect(payload.stale).toBeUndefined();
    expect(payload.error).toContain("search_indexer_timeout");
  });
});

/** Runs `fn` with `Date.now` reading `nowMs`, and puts the clock back afterwards. */
async function withNow<T>(nowMs: number, fn: () => Promise<T>): Promise<T> {
  const spy = vi.spyOn(Date, "now").mockReturnValue(nowMs);
  try {
    return await fn();
  } finally {
    spy.mockRestore();
  }
}
