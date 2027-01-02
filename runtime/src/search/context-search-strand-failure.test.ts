import { describe, expect, it } from "vitest";
import { TimeoutError } from "../infra/timeout.js";
import { FoldApiError } from "../knowledge/fold-client.js";
import { describeStrandFailure, isSearchIndexerTimeoutError } from "./context-search-shared.js";

/**
 * describeStrandFailure classifies a strand's failure by its name, not by
 * instanceof, because errors cross plugin bundle copies. The context search's
 * own TimeoutError was replaced by infra/timeout.ts's, which keeps the name.
 */
describe("describeStrandFailure", () => {
  it("reads the shared deadline's TimeoutError as a timeout", () => {
    expect(describeStrandFailure("notes", new TimeoutError("search notes", 1500), 1500)).toBe(
      "[notes] timed out (1500ms)",
    );
  });

  it("reads the request gate's deadline as a timeout too", () => {
    const gateTimeout = Object.assign(new Error('timed out (800ms after admission by gate "fold")'), {
      name: "GateTimeoutError",
    });
    expect(describeStrandFailure("fold", gateTimeout, 800)).toBe("[fold] timed out (800ms)");
  });

  it("says a Fold server that is stopped is not answering, never the raw request", () => {
    const failed = (status: number, code?: string) =>
      describeStrandFailure(
        "fold:docs",
        new FoldApiError({ status, method: "POST", path: "/projects/p-1/search", ...(code ? { code } : {}) }),
        500,
      );
    const down = "[fold:docs] not searched: its Fold server is not answering. Try it again later";
    for (const status of [404, 502, 503, 504]) {
      expect(failed(status)).toBe(down);
    }
    expect(describeStrandFailure("fold:docs", new TypeError("fetch failed"), 500)).toBe(down);
    // Fold's own answer carries a code or a message and keeps it, and so does a fault inside Fold.
    const own = new FoldApiError({ status: 404, method: "POST", path: "/projects/p-1/search", message: "No project" });
    expect(describeStrandFailure("fold:docs", own, 500)).toContain("No project");
    expect(failed(404, "project_not_found")).toBe("[fold:docs] error: Fold API POST /projects/p-1/search failed (404)");
    expect(failed(500)).toBe("[fold:docs] error: Fold API POST /projects/p-1/search failed (500)");
  });

  it("reads search-indexer 504 and transport timeout errors as timeouts, without catching Fold 504, 503 busy, or non-timeout errors echoing search_timeout", () => {
    const http504 = new Error('search_indexer_http_504:{"ok":false,"error":"search_timeout"}');
    const transport = new Error("search_indexer_timeout: POST /search did not respond within 10000ms");
    const busy503 = new Error('search_indexer_http_503:{"ok":false,"error":"search_busy"}');
    const badRequest400 = new Error(
      'search_indexer_http_400:{"ok":false,"error":"invalid_search_params","message":"bad filter near \\"search_timeout\\""}',
    );
    const genericWithText = new Error('Fold API POST /projects/p-1/search failed (400): bad query "search_timeout"');
    const fold504 = new FoldApiError({ status: 504, method: "POST", path: "/projects/p-1/search" });

    expect(isSearchIndexerTimeoutError(http504)).toBe(true);
    expect(isSearchIndexerTimeoutError(transport)).toBe(true);
    expect(isSearchIndexerTimeoutError(busy503)).toBe(false);
    expect(isSearchIndexerTimeoutError(badRequest400)).toBe(false);
    expect(isSearchIndexerTimeoutError(genericWithText)).toBe(false);
    expect(isSearchIndexerTimeoutError(fold504)).toBe(false);

    expect(describeStrandFailure("fts5", http504, 8500)).toBe("[fts5] timed out (8500ms)");
    expect(describeStrandFailure("fts5", transport, 8500)).toBe("[fts5] timed out (8500ms)");
    expect(describeStrandFailure("fts5", busy503, 8500)).toBe(
      '[fts5] error: search_indexer_http_503:{"ok":false,"error":"search_busy"}',
    );
    expect(describeStrandFailure("fts5", badRequest400, 8500)).toBe(`[fts5] error: ${badRequest400.message}`);
    expect(describeStrandFailure("fold:docs", genericWithText, 3500)).toBe(
      `[fold:docs] error: ${genericWithText.message}`,
    );
  });

  it("keeps any other failure's message", () => {
    expect(describeStrandFailure("fts5", new Error("index unavailable"), 500)).toBe("[fts5] error: index unavailable");
  });
});
