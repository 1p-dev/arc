import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainEventRecord } from "../infra/domain-events/types.js";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const crawlState = vi.hoisted(() => ({
  active: 0,
  maxActive: 0,
  started: [] as Array<{ workspaceId: string; changedPaths?: string[] }>,
  gates: new Map<string, Deferred<void>>(),
}));

vi.mock("./search-documents.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./search-documents.js")>();
  return {
    ...actual,
    buildWorkspaceFileSearchScope: vi.fn(async (workspaceId: string, hint?: { changedPaths?: string[] }) => {
      crawlState.active += 1;
      crawlState.maxActive = Math.max(crawlState.maxActive, crawlState.active);
      crawlState.started.push({ workspaceId, changedPaths: hint?.changedPaths });
      const gate = crawlState.gates.get(workspaceId);
      try {
        if (gate) {
          await gate.promise;
        }
        return {
          workspaceId,
          fileCount: 1,
          capped: false,
          fingerprint: `fp-${workspaceId}`,
          metaFingerprint: `meta-${workspaceId}`,
          files: new Map([["README.md", "10:1"]]),
          documentId: (relPath: string) => `${workspaceId}:${relPath}`,
          documents: () => [],
          documentsFor: () => [],
        };
      } finally {
        crawlState.active -= 1;
      }
    }),
  };
});

function workspaceEvent(workspaceId: string, paths?: string[]): DomainEventRecord {
  return {
    seq: 1,
    type: "workspace.files.updated",
    scopeKey: `workspace_files:${workspaceId}`,
    entityType: "workspace_files",
    entityId: workspaceId,
    workspaceId,
    createdAt: "2026-12-08T19:28:48.000Z",
    payload: paths ? { origin: "watcher", paths } : undefined,
  };
}

const originalFetch = globalThis.fetch;
const originalUrl = process.env.SEARCH_INDEXER_URL;
const originalDebounce = process.env.SEARCH_INDEXER_WORKSPACE_DEBOUNCE_MS;
const originalConcurrency = process.env.SEARCH_INDEXER_WORKSPACE_CONCURRENCY;

beforeEach(() => {
  crawlState.active = 0;
  crawlState.maxActive = 0;
  crawlState.started = [];
  crawlState.gates.clear();
  process.env.SEARCH_INDEXER_URL = "http://127.0.0.1:9999";
  process.env.SEARCH_INDEXER_WORKSPACE_DEBOUNCE_MS = "15";
  delete process.env.SEARCH_INDEXER_WORKSPACE_CONCURRENCY;
  globalThis.fetch = vi.fn(async () => {
    return new Response(JSON.stringify({ indexed: 0, deleted: 0, scopeCount: 1 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalUrl === undefined) {
    delete process.env.SEARCH_INDEXER_URL;
  } else {
    process.env.SEARCH_INDEXER_URL = originalUrl;
  }
  if (originalDebounce === undefined) {
    delete process.env.SEARCH_INDEXER_WORKSPACE_DEBOUNCE_MS;
  } else {
    process.env.SEARCH_INDEXER_WORKSPACE_DEBOUNCE_MS = originalDebounce;
  }
  if (originalConcurrency === undefined) {
    delete process.env.SEARCH_INDEXER_WORKSPACE_CONCURRENCY;
  } else {
    process.env.SEARCH_INDEXER_WORKSPACE_CONCURRENCY = originalConcurrency;
  }
});

async function waitForCondition(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("search-indexer workspace rebuild concurrency cap", () => {
  it("caps concurrent workspace rebuilds at 2 across a 6-workspace burst and drains the queue cleanly", async () => {
    const { createSearchIndexerSink } = await import("./search-indexer.js");
    const consumer = createSearchIndexerSink();
    expect(consumer).not.toBeNull();
    if (!consumer) {
      throw new Error("expected search indexer sink");
    }

    const ids = ["ws-1", "ws-2", "ws-3", "ws-4", "ws-5", "ws-6"];
    for (const id of ids) {
      crawlState.gates.set(id, deferred<void>());
    }

    // Trigger all 6 workspaces simultaneously (post-restart burst).
    for (const id of ids) {
      await consumer.handle(workspaceEvent(id, ["a.md"]));
    }

    // Wait for debounce to fire and saturate the concurrency limit.
    await waitForCondition(() => crawlState.started.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(crawlState.active).toBe(2);
    expect(crawlState.maxActive).toBe(2);
    expect(crawlState.started.map((s) => s.workspaceId)).toEqual(["ws-1", "ws-2"]);

    // While ws-3 is queued, another event for ws-3 merges its changedPaths without duplicating the run.
    await consumer.handle(workspaceEvent("ws-3", ["b.md"]));

    // Reject ws-1 to confirm a failure still releases its slot cleanly.
    crawlState.gates.get("ws-1")!.reject(new Error("transient crawl error"));
    await waitForCondition(() => crawlState.started.length === 3);
    expect(crawlState.maxActive).toBe(2);
    expect(crawlState.started[2]?.workspaceId).toBe("ws-3");
    expect(crawlState.started[2]?.changedPaths?.toSorted()).toEqual(["a.md", "b.md"]);

    // Release remaining workspaces one by one; concurrency must never exceed 2.
    for (const id of ["ws-2", "ws-3", "ws-4", "ws-5", "ws-6"]) {
      crawlState.gates.get(id)!.resolve();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(crawlState.maxActive).toBe(2);
    }

    await waitForCondition(() => crawlState.started.length === 6 && crawlState.active === 0);
    expect(crawlState.started.map((s) => s.workspaceId)).toEqual(ids);
    expect(crawlState.maxActive).toBe(2);
  });
});
