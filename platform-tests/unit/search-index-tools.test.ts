/**
 * The three search-index agent tools and the indexer admin calls behind them
 * (chunk 20 pins, 2026-08-30).
 *
 * `search_query`, `search_index_status` and `search_reindex` had no suite at
 * all, and `getSearchIndexerStatus` / `triggerSearchIndexerFullReindex` were
 * only ever MOCKED -- four suites stub them and none drives one. These run
 * against a real HTTP server standing in for the indexer, so the request the
 * runtime makes and the shape it hands the model are both pinned.
 */
import http from "node:http";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createSearchIndexStatusTool,
  createSearchQueryTool,
  createSearchReindexTool,
} from "../../runtime/src/agents/tools/search-index-tools.js";
import {
  getSearchIndexerStatus,
  triggerSearchIndexerFullReindex,
} from "../../runtime/src/search/search-indexer.js";

type Capture = { method: string; url: string; body: string };

let server: http.Server;
let captured: Capture[];
let reply: { status: number; body: unknown };
let previousUrl: string | undefined;

beforeEach(async () => {
  captured = [];
  reply = { status: 200, body: { ok: true } };
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      captured.push({
        method: req.method ?? "",
        url: req.url ?? "",
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  previousUrl = process.env.SEARCH_INDEXER_URL;
  process.env.SEARCH_INDEXER_URL = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  if (previousUrl === undefined) delete process.env.SEARCH_INDEXER_URL;
  else process.env.SEARCH_INDEXER_URL = previousUrl;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("the search-index tool surface", () => {
  it("pins the three tool names, labels and required parameters", () => {
    const query = createSearchQueryTool("main");
    const status = createSearchIndexStatusTool();
    const reindex = createSearchReindexTool();

    expect([query.name, status.name, reindex.name])
      .toEqual(["search_query", "search_index_status", "search_reindex"]);
    expect([query.label, status.label, reindex.label])
      .toEqual(["Search", "Search Index Status", "Search Reindex"]);
    expect(query.parameters.required).toEqual(["q"]);
    // publicChats from 2026-10-20 (audit item A3): a public sandboxed agent's
    // chats come back only on request, fenced.
    expect(Object.keys(query.parameters.properties))
      .toEqual(["q", "type", "filter", "limit", "offset", "publicChats"]);
    // The two admin tools take nothing: an agent cannot narrow or target them.
    expect(status.parameters.properties).toEqual({});
    expect(reindex.parameters.properties).toEqual({});
    expect(Buffer.byteLength(query.description, "utf8")).toBe(113);
    expect(Buffer.byteLength(status.description, "utf8")).toBe(48);
    expect(Buffer.byteLength(reindex.description, "utf8")).toBe(49);
  });
});

describe("search_query", () => {
  it("passes the caller's parameters through and returns the indexer's page", async () => {
    reply = {
      status: 200,
      body: {
        hits: [{ id: "doc-1", title: "Alpha" }],
        query: "needle",
        processingTimeMs: 3,
        estimatedTotalHits: 41,
      },
    };
    const result = await createSearchQueryTool("main", { senderIsOwner: true }).execute("call", {
      q: "needle",
      type: "workspace_file",
      filter: 'scope_key = "job:abc"',
      limit: 10,
      offset: 5,
    });

    expect(result).toEqual({
      status: "ok",
      hits: [{ id: "doc-1", title: "Alpha" }],
      query: "needle",
      processingTimeMs: 3,
      estimatedTotalHits: 1,
    });
    expect(captured[0]?.method).toBe("GET");
    expect(captured[0]?.url).toContain("q=needle");
    expect(captured[0]?.url).toContain("type=workspace_file");
    expect(captured[0]?.url).toContain("limit=10");
    expect(captured[0]?.url).toContain("offset=5");
  });

  it("reports an indexer failure as a tool error rather than throwing", async () => {
    reply = { status: 500, body: { error: "boom" } };
    const result = await createSearchQueryTool("main").execute("call", { q: "needle" });

    expect(result).toMatchObject({ status: "error", error: "search_query_failed" });
    expect(String((result as unknown as { message: string }).message)).toContain("500");
  });

  it("explains a 504 search timeout with actionable advice instead of a bare status code", async () => {
    reply = { status: 504, body: { ok: false, error: "search_timeout" } };
    const result = await createSearchQueryTool("main").execute("call", {
      q: "deploy check status",
      filter: 'session_key = "agent:main:aa:long"',
    });

    expect(result).toMatchObject({
      status: "error",
      error: "search_query_failed",
      message: expect.stringMatching(/timed out.*fewer or rarer words/i),
    });
    expect(result).not.toHaveProperty("hits");
    const errMessage = "message" in result && typeof result.message === "string" ? result.message : "";
    expect(errMessage).not.toContain("search_indexer_http_504");
  });

  it("includes an incomplete-results notice when the indexer returns partial first-pass hits", async () => {
    reply = {
      status: 200,
      body: {
        hits: [{ id: "doc-1", title: "Alpha" }],
        query: "deploy check status",
        processingTimeMs: 420,
        estimatedTotalHits: 1,
        partial: true,
      },
    };
    const result = await createSearchQueryTool("main", { senderIsOwner: true }).execute("call", {
      q: "deploy check status",
    });

    expect(result).toMatchObject({
      status: "ok",
      hits: [{ id: "doc-1", title: "Alpha" }],
      notice: expect.stringMatching(/only results with all the words.*wider search ran out of time.*fewer or rarer words/i),
    });
  });

  it("omits the partial notice when a search finishes normally", async () => {
    reply = {
      status: 200,
      body: {
        hits: [
          { id: "doc-1", title: "Alpha" },
          { id: "doc-2", title: "Beta" },
        ],
        query: "deploy check",
        processingTimeMs: 35,
        estimatedTotalHits: 2,
      },
    };
    const result = await createSearchQueryTool("main", { senderIsOwner: true }).execute("call", {
      q: "deploy check",
    });

    expect(result).toMatchObject({ status: "ok", estimatedTotalHits: 2 });
    expect(result).not.toHaveProperty("notice");
  });

  it("searches for the empty string rather than refusing a missing query", async () => {
    reply = { status: 200, body: { hits: [], query: "", processingTimeMs: 0 } };
    const result = await createSearchQueryTool("main").execute("call", {});

    expect(result).toMatchObject({ status: "ok", hits: [] });
    expect(captured).toHaveLength(1);
  });
});

describe("search_index_status", () => {
  it("reports the indexer's status with the watcher stats beside it", async () => {
    reply = {
      status: 200,
      body: {
        ok: true,
        version: "1.4.0",
        indexName: "player-one",
        documents: { total: 1200 },
        runs: { total: 3, successful: 3, failed: 0 },
      },
    };
    const result = await createSearchIndexStatusTool().execute();

    expect(result).toMatchObject({
      status: "ok",
      configured: true,
      ok: true,
      version: "1.4.0",
      indexName: "player-one",
      documents: { total: 1200 },
    });
    // No watcher has been started in this process, and that is a null rather
    // than a missing key: the caller can tell "not watching" from "no answer".
    expect((result as unknown as { watchers: unknown }).watchers).toBeNull();
    expect(captured[0]?.url).toBe("/admin/status");
  });

  it("answers configured:false, ok:false with no request when no indexer is set", async () => {
    delete process.env.SEARCH_INDEXER_URL;
    const status = await getSearchIndexerStatus();

    expect(status).toEqual({ configured: false, ok: false, error: "SEARCH_INDEXER_URL not set" });
    expect(captured).toHaveLength(0);
  });

  it("stays configured:true and reports the error when the indexer is unreachable", async () => {
    reply = { status: 503, body: { error: "down" } };
    const status = await getSearchIndexerStatus();

    // The distinction matters to the operator: "not configured" is a setup
    // question, "configured but failing" is an incident.
    expect(status.configured).toBe(true);
    expect(status.ok).toBe(false);
    expect(status.error).toContain("503");
  });
});

describe("search_reindex", () => {
  it("returns the accepted run and whether it attached to one already in flight", async () => {
    reply = {
      status: 200,
      body: { ok: true, runId: "run-9", accepted: true, alreadyRunning: true, indexed: 0, deleted: 0 },
    };
    const result = await createSearchReindexTool().execute();

    // alreadyRunning is load-bearing: without it a driver polling for "its" run
    // id cannot tell it attached to the startup sweep (2026-08-17).
    expect(result).toEqual({
      status: "ok",
      runId: "run-9",
      accepted: true,
      alreadyRunning: true,
      indexed: 0,
      deleted: 0,
    });
    expect(captured[0]?.method).toBe("POST");
    expect(captured[0]?.url).toBe("/admin/reindex/full");
  });

  it("reports the indexer's own refusal as a tool error", async () => {
    reply = { status: 200, body: { ok: false, error: "index locked" } };
    const result = await createSearchReindexTool().execute();

    expect(result).toEqual({
      status: "error",
      error: "search_reindex_failed",
      message: "index locked",
    });
  });

  it("refuses with no request when no indexer is set", async () => {
    delete process.env.SEARCH_INDEXER_URL;
    const outcome = await triggerSearchIndexerFullReindex();

    expect(outcome).toEqual({ ok: false, error: "SEARCH_INDEXER_URL not set" });
    expect(captured).toHaveLength(0);
  });
});
