/**
 * The whole-store read charges itself to a name, always.
 *
 * `loadSessionStore` reads and `JSON.parse`s every row of one agent's
 * namespace, synchronously. On ai.host.example.com on 2026-09-08 that measured 604 ms
 * for the `main` namespace -- 7,343 rows carrying 27.7 MB of `data_json`, 300 ms
 * in SQLite and 304 ms in `JSON.parse`, on the tenant's own CPU -- and not one
 * of the 222 `[event-loop] blocked` lines that shakedown produced named it,
 * because the only instrument on the path was a `console.error` behind an env
 * var nobody had set.
 *
 * So the read is timed unconditionally and charged to `infra/loop-holders.ts`,
 * which the lag monitor drains on every tick. The clock is scripted here rather
 * than waited for: a test that seeded rows until the read took a measurable
 * millisecond would pin the box it ran on, not the instrument.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordLoopHolder, takeBusiestLoopHolderSinceLastRead } from "../../infra/loop-holders.js";
import { clearSessionStoreCacheForTest, loadSessionStore, upsertSessionStoreEntry } from "../sessions.js";

/**
 * Read the store with a scripted elapsed time. The first `Date.now()` inside the
 * read is its start and the last is its end, so pinning every call after the
 * first to one later value makes the recorded duration exact whatever else on
 * the path happens to ask the clock.
 */
function loadStoreTaking(storePath: string, elapsedMs: number): Record<string, unknown> {
  let first = true;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => {
    if (first) {
      first = false;
      return 1_000;
    }
    return 1_000 + elapsedMs;
  });
  try {
    return loadSessionStore(storePath);
  } finally {
    spy.mockRestore();
  }
}

describe("the whole-store session read names itself", () => {
  let tempDir = "";
  let storePath = "";

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "easy-readall-holder-"));
    // Under `agents/<id>/sessions/` so the namespace is the agent id, which is
    // what makes the holder name useful: the cost is per agent, and which agent
    // is what says whether the caller should have been a point query.
    storePath = path.join(tempDir, "agents", "main", "sessions", "sessions.json");
    await fs.mkdir(path.dirname(storePath), { recursive: true });
    await fs.writeFile(storePath, "{}", "utf-8");
    takeBusiestLoopHolderSinceLastRead();
  });

  afterEach(async () => {
    clearSessionStoreCacheForTest();
    takeBusiestLoopHolderSinceLastRead();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("charges the read to the agent namespace it read", async () => {
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: "agent:main:webchat:dm:reader",
      entry: { sessionId: "11111111-1111-4111-8111-111111111111", updatedAt: 1_700_000_000_000 },
    });

    const store = loadStoreTaking(storePath, 604);

    expect(Object.keys(store)).toContain("agent:main:webchat:dm:reader");
    expect(takeBusiestLoopHolderSinceLastRead()).toEqual({
      name: "session-store:read-all:main",
      holds: 1,
      ms: 604,
    });
  });

  it("wins the window against a cheaper section, which is the point of naming it", async () => {
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: "agent:main:webchat:dm:reader",
      entry: { sessionId: "22222222-2222-4222-8222-222222222222", updatedAt: 1_700_000_000_000 },
    });

    // A named synchronous section in the same window, of the size the two
    // instrumented call sites actually record. Before this instrument the read
    // was invisible and a 29 ms `system-entry:idempotent` was the only name the
    // tenant's blocked lines ever carried.
    recordLoopHolder("system-entry:idempotent", 29);
    loadStoreTaking(storePath, 604);

    expect(takeBusiestLoopHolderSinceLastRead()?.name).toBe("session-store:read-all:main");
  });

  it("adds no name for a read too short to measure", async () => {
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: "agent:main:webchat:dm:reader",
      entry: { sessionId: "33333333-3333-4333-8333-333333333333", updatedAt: 1_700_000_000_000 },
    });

    // A small tenant reads its store in under a millisecond, and a holder that
    // can never win is a name in the map for nothing. `recordLoopHolder` drops
    // it, which is what makes this instrument affordable as an always-on one.
    loadStoreTaking(storePath, 0);

    expect(takeBusiestLoopHolderSinceLastRead()).toBeNull();
  });
});
