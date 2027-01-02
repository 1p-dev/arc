/**
 * Transport cover for the project-scoped search path (issue #258).
 *
 * A project's membership is too large for a query string -- a 549-session project on
 * the developer's own runtime serialises to tens of KB -- so a scoped search goes over
 * POST. An indexer that predates the contract has no POST /search, and search must
 * degrade to the old unscoped GET rather than fail outright.
 */
import http from "node:http";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { querySearchIndex } from "../../runtime/src/search/search-indexer.js";

type Capture = { method: string; url: string; body: string };

let server: http.Server;
let captured: Capture[];
let respond: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;
let previousUrl: string | undefined;

beforeEach(async () => {
  captured = [];
  respond = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ hits: [{ id: "hit-1" }], query: "needle", processingTimeMs: 1 }));
  };
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      captured.push({ method: req.method ?? "", url: req.url ?? "", body });
      respond(req, res, body);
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

describe("querySearchIndex membership transport", () => {
  it("keeps an unscoped search on GET with query parameters", async () => {
    const result = await querySearchIndex({ q: "needle", limit: 20 });

    expect(result.hits).toEqual([{ id: "hit-1" }]);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.method).toBe("GET");
    expect(captured[0]?.url).toContain("q=needle");
    expect(captured[0]?.body).toBe("");
  });

  it("sends a scoped search over POST with the membership in the body", async () => {
    const membership = { sessions: ["s-1", "s-2"], workspaces: [], jobs: [], agents: ["a-1"] };
    await querySearchIndex({ q: "needle", limit: 20, membership });

    expect(captured).toHaveLength(1);
    expect(captured[0]?.method).toBe("POST");
    expect(JSON.parse(captured[0]?.body ?? "{}")).toEqual({
      q: "needle",
      limit: 20,
      membership,
    });
  });

  it("carries a membership far larger than any query string would allow", async () => {
    const sessions = Array.from({ length: 600 }, (_, i) => `agent:main:aa:session-${i}-${"x".repeat(20)}`);
    await querySearchIndex({ q: "needle", membership: { sessions } });

    const body = captured[0]?.body ?? "";
    // Comfortably past the ~16KB header budget a GET would have to fit inside.
    expect(body.length).toBeGreaterThan(20_000);
    expect(JSON.parse(body).membership.sessions).toHaveLength(600);
  });

  it("falls back to the unscoped GET when the indexer has no POST /search", async () => {
    respond = (req, res) => {
      if (req.method === "POST") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "not_found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ hits: [{ id: "legacy" }], query: "needle", processingTimeMs: 1 }));
    };

    const result = await querySearchIndex({ q: "needle", limit: 20, membership: { sessions: ["s-1"] } });

    // Degraded, not broken: callers still post-filter, so this is the old behaviour.
    expect(result.hits).toEqual([{ id: "legacy" }]);
    expect(captured.map((c) => c.method)).toEqual(["POST", "GET"]);
    expect(captured[1]?.url).toContain("q=needle");
  });

  it("does not swallow a real indexer error behind the fallback", async () => {
    respond = (_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "boom" }));
    };

    await expect(querySearchIndex({ q: "needle", membership: { sessions: ["s-1"] } }))
      .rejects.toThrow(/search_indexer_http_500/);
    expect(captured.map((c) => c.method)).toEqual(["POST"]);
  });

  it("turns a partial answer into the standard 504 timeout error unless acceptPartial is set", async () => {
    respond = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          hits: [{ id: "pass1-only" }],
          query: "needle",
          processingTimeMs: 400,
          estimatedTotalHits: 1,
          partial: true,
        }),
      );
    };

    await expect(querySearchIndex({ q: "needle" })).rejects.toThrow(
      'search_indexer_http_504:{"ok":false,"error":"search_timeout"}',
    );
    await expect(querySearchIndex({ q: "needle" }, { acceptPartial: false })).rejects.toThrow(
      'search_indexer_http_504:{"ok":false,"error":"search_timeout"}',
    );

    const accepted = await querySearchIndex({ q: "needle" }, { acceptPartial: true });
    expect(accepted).toMatchObject({
      hits: [{ id: "pass1-only" }],
      partial: true,
    });
  });
});
