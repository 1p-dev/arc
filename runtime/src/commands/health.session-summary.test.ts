import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The health snapshot refreshes on a timer (every five minutes since
 * 2026-10-18, every minute before), on every client connect and behind the
 * `health` RPC, so its session summary must stay O(1) in the size of the
 * session store. An earlier revision derived the same two values by streaming
 * every row, which deserialized each entry blob: on a 6k-session store that
 * parsed ~20 MB of JSON per refresh and blocked the runtime's only thread for
 * 200-500ms, once a minute, forever.
 *
 * These tests pin the shape of the reads, not just the returned values. A
 * correctness-only test would still pass if someone reintroduced a full scan,
 * which is precisely the regression worth catching.
 */

type TestRow = { sessionKey: string; entry: { updatedAt: number } };

let testConfig: Record<string, unknown> = {};
let storeRows: TestRow[] = [];
let listPageCalls: Array<{ limit?: number; order?: string }> = [];
let forEachCalls = 0;
let loadAllCalls = 0;
let getHealthSnapshot: typeof import("./health.js").getHealthSnapshot;

const rowsNewestFirst = () => storeRows.toSorted((a, b) => b.entry.updatedAt - a.entry.updatedAt);

beforeEach(async () => {
  vi.resetModules();
  listPageCalls = [];
  forEachCalls = 0;
  loadAllCalls = 0;

  vi.doMock("../config/config.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../config/config.js")>();
    return { ...actual, loadConfig: () => testConfig };
  });

  vi.doMock("../config/sessions.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../config/sessions.js")>();
    return {
      ...actual,
      resolveStorePath: () => "/tmp/sessions.json",
      SessionStore: {
        ...actual.SessionStore,
        count: () => storeRows.length,
        getMany: (_storePath: string, sessionKeys: readonly string[]) =>
          new Map(
            storeRows
              .filter((row) => sessionKeys.includes(row.sessionKey))
              .map((row) => [row.sessionKey, row.entry as never]),
          ),
        listPage: (_storePath: string, opts: { limit?: number; order?: string } = {}) => {
          listPageCalls.push({ limit: opts.limit, order: opts.order });
          const ordered = opts.order === "oldest" ? rowsNewestFirst().toReversed() : rowsNewestFirst();
          const rows = (opts.limit != null && opts.limit >= 0 ? ordered.slice(0, opts.limit) : ordered) as never;
          return { rows, corruptRows: [], scanned: (rows as unknown[]).length };
        },
        // The scans this summary must never perform again.
        forEach: () => {
          forEachCalls += 1;
        },
        loadAll: () => {
          loadAllCalls += 1;
          return {};
        },
      },
    };
  });

  const { setActivePluginRegistry } = await import("../plugins/runtime.js");
  const { createTestRegistry } = await import("../test-utils/channel-plugins.js");
  setActivePluginRegistry(createTestRegistry([]));
  ({ getHealthSnapshot } = await import("./health.js"));
});

afterEach(() => {
  vi.doUnmock("../config/config.js");
  vi.doUnmock("../config/sessions.js");
  vi.resetModules();
});

const makeRows = (n: number): TestRow[] =>
  Array.from({ length: n }, (_, i) => ({
    sessionKey: `agent:main:aa:session-${i}`,
    // Ascending index means ascending recency, so `session-<n-1>` is newest.
    entry: { updatedAt: 1_000 + i },
  }));

describe("health snapshot session summary", () => {
  beforeEach(() => {
    testConfig = { session: { store: "/tmp/x" } };
  });

  it("reads a bounded page instead of streaming the whole store", async () => {
    storeRows = makeRows(5_000);

    const snap = await getHealthSnapshot({ timeoutMs: 10, probe: false });

    expect(snap.sessions.count).toBe(5_000);
    // The guard that matters: no whole-store traversal at any size.
    expect(forEachCalls).toBe(0);
    expect(loadAllCalls).toBe(0);
    expect(listPageCalls).toHaveLength(1);
    const limit = listPageCalls[0]?.limit;
    expect(limit).toBeDefined();
    // Five shown, plus headroom for the pseudo-keys filtered out below.
    expect(limit).toBeGreaterThanOrEqual(5);
    expect(limit).toBeLessThanOrEqual(10);
  });

  it("does not grow its read as the store grows", async () => {
    storeRows = makeRows(50);
    await getHealthSnapshot({ timeoutMs: 10, probe: false });
    const smallStoreLimit = listPageCalls[0]?.limit;

    listPageCalls = [];
    storeRows = makeRows(50_000);
    const snap = await getHealthSnapshot({ timeoutMs: 10, probe: false });

    expect(snap.sessions.count).toBe(50_000);
    expect(listPageCalls[0]?.limit).toBe(smallStoreLimit);
    expect(forEachCalls).toBe(0);
    expect(loadAllCalls).toBe(0);
  });

  it("returns the five most recent sessions, newest first", async () => {
    storeRows = makeRows(20);

    const snap = await getHealthSnapshot({ timeoutMs: 10, probe: false });

    expect(snap.sessions.recent).toHaveLength(5);
    expect(snap.sessions.recent.map((entry) => entry.key)).toEqual([
      "agent:main:aa:session-19",
      "agent:main:aa:session-18",
      "agent:main:aa:session-17",
      "agent:main:aa:session-16",
      "agent:main:aa:session-15",
    ]);
    expect(listPageCalls[0]?.order).toBe("recent");
  });

  it("excludes the global and unknown pseudo-keys from the count and the recent list", async () => {
    // Both pseudo-keys are newer than every real session, so a summary that
    // failed to filter them would surface them at the top of `recent`.
    storeRows = [
      { sessionKey: "global", entry: { updatedAt: 9_000 } },
      { sessionKey: "unknown", entry: { updatedAt: 8_999 } },
      ...makeRows(6),
    ];

    const snap = await getHealthSnapshot({ timeoutMs: 10, probe: false });

    expect(snap.sessions.count).toBe(6);
    const keys = snap.sessions.recent.map((entry) => entry.key);
    expect(keys).not.toContain("global");
    expect(keys).not.toContain("unknown");
    expect(keys[0]).toBe("agent:main:aa:session-5");
    expect(keys).toHaveLength(5);
  });

  it("still fills five recent rows when the pseudo-keys are the newest", async () => {
    // Regression guard on the over-fetch: without headroom the two pseudo-keys
    // would eat two of the five slots and the summary would return only three.
    storeRows = [
      { sessionKey: "global", entry: { updatedAt: 9_000 } },
      { sessionKey: "unknown", entry: { updatedAt: 8_999 } },
      ...makeRows(10),
    ];

    const snap = await getHealthSnapshot({ timeoutMs: 10, probe: false });

    expect(snap.sessions.recent).toHaveLength(5);
    expect(snap.sessions.count).toBe(10);
  });

  it("reports an empty store without reading any rows", async () => {
    storeRows = [];

    const snap = await getHealthSnapshot({ timeoutMs: 10, probe: false });

    expect(snap.sessions.count).toBe(0);
    expect(snap.sessions.recent).toEqual([]);
    expect(forEachCalls).toBe(0);
    expect(loadAllCalls).toBe(0);
  });
});
