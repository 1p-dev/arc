/**
 * Searching Fold while its embedding provider is down (fold#41, Fold issue #39).
 *
 * Fold 0.5.52 replaced the bare 500 that a search used to return during a
 * provider outage with a typed `503 {"error":{"code":"EMBEDDING_UNAVAILABLE"}}`,
 * precisely so a caller can say "the provider is down, retry" instead of
 * "search failed". Until this change every Fold search caller in the runtime
 * turned it back into a generic failure -- an agent reading
 * `[fold:player-one-docs] error: Fold API POST /projects/.../search failed (503)`
 * cannot tell a broken index from a quota outage that will clear itself, and
 * the #676 lesson is that the three honest answers must stay distinguishable.
 *
 * The mapping happens once, in the client, so every caller inherits it: the
 * search and context paths raise a named `FoldEmbeddingUnavailableError`
 * carrying one sentence, and each surface prints that sentence its own way.
 * The class lives in a leaf module with no imports because the callers that
 * name it (context_search's fan-out, the sandbox tool) must not grow an HTTP
 * client in their import graph to print a sentence.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FoldApiError, FoldClient } from "../../runtime/src/knowledge/fold-client.js";
import {
  FOLD_EMBEDDING_UNAVAILABLE_MESSAGE,
  FoldEmbeddingUnavailableError,
  isFoldEmbeddingUnavailableError,
} from "../../runtime/src/knowledge/fold-embedding-outage.js";
import { describeStrandFailure } from "../../runtime/src/search/context-search-shared.js";
import { describeSandboxSearchFailure } from "../../runtime/src/knowledge/sandbox-memory-search.js";

let server: Server;
let baseUrl: string;
let answer: { status: number; body: unknown };

beforeEach(async () => {
  answer = { status: 200, body: { query: "q", results: [] } };
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** The exact body Fold sends: `Error::EmbeddingUnavailable` renders as a 503
 *  with this code (crates/fold-core, issue #39). */
const OUTAGE = {
  status: 503,
  body: {
    error: {
      code: "EMBEDDING_UNAVAILABLE",
      message: "All embedding providers failed: 429 RESOURCE_EXHAUSTED",
    },
  },
};

describe("FoldClient maps the embedding outage once, for every caller", () => {
  it("raises the named error from search, with Fold's own detail kept", async () => {
    answer = OUTAGE;
    const client = new FoldClient(baseUrl, "token");

    const error = await client.search("pr-1", { query: "anything" }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(FoldEmbeddingUnavailableError);
    expect(isFoldEmbeddingUnavailableError(error)).toBe(true);
    expect((error as Error).message).toBe(FOLD_EMBEDDING_UNAVAILABLE_MESSAGE);
    expect((error as FoldEmbeddingUnavailableError).detail).toContain("RESOURCE_EXHAUSTED");
  });

  it("raises it from the context bundle too", async () => {
    answer = OUTAGE;
    const client = new FoldClient(baseUrl, "token");

    const error = await client.contextBundle("pr-1", { task: "anything" }).catch((e: unknown) => e);

    expect(isFoldEmbeddingUnavailableError(error)).toBe(true);
  });

  it("leaves every other failure exactly as it was", async () => {
    // CONTROL: a 503 without the code, and a 500, stay FoldApiError. The
    // mapping is on the code, not on the status, so a Fold behind a proxy that
    // 503s a whole pod is not mistaken for a provider outage.
    const client = new FoldClient(baseUrl, "token");

    answer = { status: 503, body: { error: { code: "UPSTREAM", message: "no healthy upstream" } } };
    const proxied = await client.search("pr-1", { query: "q" }).catch((e: unknown) => e);
    expect(proxied).toBeInstanceOf(FoldApiError);
    expect(isFoldEmbeddingUnavailableError(proxied)).toBe(false);

    answer = { status: 500, body: { error: { message: "boom" } } };
    const broken = await client.search("pr-1", { query: "q" }).catch((e: unknown) => e);
    expect(broken).toBeInstanceOf(FoldApiError);
    expect(isFoldEmbeddingUnavailableError(broken)).toBe(false);
  });
});

describe("the surfaces that print it", () => {
  it("context_search names the outage instead of an HTTP failure", () => {
    expect(describeStrandFailure("fold:player-one-docs", new FoldEmbeddingUnavailableError("429"), 5_000)).toBe(
      "[fold:player-one-docs] Fold's embedding provider is unavailable; retry later",
    );
  });

  it("context_search keeps every other strand line unchanged", () => {
    // CONTROL for the extraction: the three lines #676 established still read
    // exactly as they did, so the new branch is an addition and not a rewrite.
    const gateSkipped = Object.assign(new Error("at capacity"), { name: "GateSkippedError" });
    const timedOut = Object.assign(new Error("slow"), { name: "GateTimeoutError" });
    const notSearched = Object.assign(new Error("the source carries no Fold project id or slug to search"), {
      name: "SourceNotSearchedError",
    });

    expect(describeStrandFailure("fold:player-one-docs", gateSkipped, 5_000)).toBe(
      "[fold:player-one-docs] skipped (search backend at capacity)",
    );
    expect(describeStrandFailure("fts5", timedOut, 5_000)).toBe("[fts5] timed out (5000ms)");
    expect(describeStrandFailure("fold:player-one-docs", notSearched, 5_000)).toBe(
      "[fold:player-one-docs] not searched: the source carries no Fold project id or slug to search",
    );
    expect(describeStrandFailure("skills", new Error("kaput"), 5_000)).toBe("[skills] error: kaput");
  });

  it("the sandbox memory search says the same thing in its own voice", () => {
    expect(describeSandboxSearchFailure(new FoldEmbeddingUnavailableError(null))).toBe(
      "Fold's embedding provider is unavailable; retry later -- the index is fine, semantic search is not answering right now.",
    );
    // CONTROL: the existing classifications are untouched.
    expect(describeSandboxSearchFailure(Object.assign(new Error("x"), { name: "GateSkippedError" }))).toBe(
      "search backend at capacity -- retry shortly",
    );
    expect(describeSandboxSearchFailure(Object.assign(new Error("x"), { name: "TimeoutError" }))).toBe(
      "search timed out -- retry shortly",
    );
    expect(describeSandboxSearchFailure(new Error("kaput"))).toBe("search failed: kaput");
  });
});
