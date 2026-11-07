/**
 * The Fold client's file read (`FoldClient.readFile`), which the read action
 * and a hydrated search's span read share: it waits at most ten seconds over
 * the headers and the body, refuses a file past the search's ceiling by its
 * declared length before reading it, and, with no length declared, stops
 * reading at the ceiling instead of holding the whole file.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { SEARCH_FILE_MAX_BYTES } from "../search/read-limits.js";
import { FOLD_FILE_READ_TIMEOUT_MS, FoldClient } from "./fold-client.js";

type Call = { url: string; init: RequestInit };

function stubFetch(respond: (init: RequestInit) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return await respond(init);
    }),
  );
  return calls;
}

/** A body of `size` bytes in 64 KiB chunks, which counts what the reader pulled. */
function streamedBody(size: number): { stream: ReadableStream<Uint8Array>; pulled: () => number } {
  const chunk = 64 * 1024;
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= size) {
        controller.close();
        return;
      }
      const length = Math.min(chunk, size - pulled);
      pulled += length;
      controller.enqueue(new Uint8Array(length).fill(0x61));
    },
  });
  return { stream, pulled: () => pulled };
}

const client = () => new FoldClient("https://fold.test/", "token-1");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("FoldClient.readFile", () => {
  it("reads the file's text with the token, each segment encoded, under a ten-second deadline", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const calls = stubFetch(() => new Response("﻿hello\n"));
    expect(await client().readFile("proj", "a b/%2e.md")).toBe("hello\n");
    expect(calls[0].url).toBe("https://fold.test/projects/proj/files/a%20b/%252e.md");
    expect(calls[0].init.headers).toEqual({ Authorization: "Bearer token-1" });
    expect(FOLD_FILE_READ_TIMEOUT_MS).toBe(10_000);
    expect(timeout).toHaveBeenCalledWith(FOLD_FILE_READ_TIMEOUT_MS);
    expect(calls[0].init.signal).toBe(timeout.mock.results[0].value);
  });

  it("keeps the status in a failed read, which the read action reads a missing file by", async () => {
    stubFetch(() => new Response("not found", { status: 404 }));
    await expect(client().readFile("proj", "gone.md")).rejects.toThrow("Fold file read failed (404): gone.md");
  });

  it("refuses a file whose declared length is past the ceiling, without reading its body", async () => {
    stubFetch(() => new Response("tiny", { headers: { "content-length": String(SEARCH_FILE_MAX_BYTES + 1) } }));
    await expect(client().readFile("proj", "huge.md")).rejects.toThrow(
      `Fold file read failed: huge.md is larger than the ${SEARCH_FILE_MAX_BYTES}-byte read limit`,
    );
  });

  it("stops reading at the ceiling when no length is declared", async () => {
    const body = streamedBody(SEARCH_FILE_MAX_BYTES * 4);
    stubFetch(() => new Response(body.stream));
    await expect(client().readFile("proj", "endless.md")).rejects.toThrow(
      `Fold file read failed: endless.md is larger than the ${SEARCH_FILE_MAX_BYTES}-byte read limit`,
    );
    expect(body.pulled()).toBeLessThanOrEqual(SEARCH_FILE_MAX_BYTES + 2 * 64 * 1024);
  });

  it("reads a file exactly at the ceiling", async () => {
    const body = streamedBody(SEARCH_FILE_MAX_BYTES);
    stubFetch(() => new Response(body.stream));
    expect(await client().readFile("proj", "full.md")).toHaveLength(SEARCH_FILE_MAX_BYTES);
  });

  it("says the read timed out when the deadline passes", async () => {
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(
      AbortSignal.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
    );
    // fetch rejects as it does when its signal fires: with the deadline's error.
    stubFetch(async (init) => {
      if (init.signal?.aborted) {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return new Response("late");
    });
    await expect(client().readFile("proj", "slow.md")).rejects.toThrow("Fold file read timed out after 10 s: slow.md");
  });
});
