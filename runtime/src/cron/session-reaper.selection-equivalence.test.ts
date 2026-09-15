/**
 * The reaper's new indexed selection is the same set as its old whole-store one.
 *
 * #735: the sweep is a DELETION path, and it is the prime suspect for the burst
 * of eight `session-store:read-all:main` holds that arrives five minutes after
 * every boot on ai.host.example.com. Moving it off the whole-store read is worth doing
 * and would be unforgivable to get subtly wrong, so the selection is proved
 * against the implementation it replaces before anything deletes: the same set
 * of keys, and the same `sessionId -> sessionFile` map handed to the transcript
 * archive step. (Not the same ORDER -- the old one never had a defined one; see
 * `sorted` below.)
 *
 * The old selection is kept here verbatim rather than described, so a future
 * change to the SQL is compared against what actually shipped.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import * as sessionsDb from "../config/sessions/sessions-db.js";
import {
  clearSessionStoreCacheForTest,
  listExpiredCronRunEntries,
  loadSessionStore,
  upsertSessionStoreEntry,
} from "../config/sessions.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import type { Logger } from "./service/state.js";
import { resetReaperThrottle, sweepCronRunSessions } from "./session-reaper.js";

type Selection = {
  keys: string[];
  prunedSessions: Array<[string | undefined, string | undefined]>;
};

/**
 * The pre-#735 selection, lifted unchanged from `sweepCronRunSessions`: one
 * whole-store read, then `Object.keys` filtered by `isCronRunSessionKey` and
 * `(entry.updatedAt ?? 0) < cutoff`, keeping the last `sessionFile` seen per
 * `sessionId`.
 */
function selectTheOldWay(storePath: string, cutoff: number): Selection {
  const store = loadSessionStore(storePath, "test:old-selection");
  const keys: string[] = [];
  const prunedSessions = new Map<string | undefined, string | undefined>();
  for (const key of Object.keys(store)) {
    if (!isCronRunSessionKey(key)) {
      continue;
    }
    const entry = store[key];
    if (!entry) {
      continue;
    }
    const updatedAt = entry.updatedAt ?? 0;
    if (updatedAt < cutoff) {
      if (!prunedSessions.has(entry.sessionId) || entry.sessionFile) {
        prunedSessions.set(entry.sessionId, entry.sessionFile);
      }
      keys.push(key);
    }
  }
  return { keys, prunedSessions: [...prunedSessions.entries()] };
}

/** The post-#735 selection: SQL picks the candidates, the same predicate decides. */
function selectTheNewWay(storePath: string, cutoff: number): Selection {
  const keys: string[] = [];
  const prunedSessions = new Map<string | undefined, string | undefined>();
  for (const row of listExpiredCronRunEntries(storePath, cutoff)) {
    if (!isCronRunSessionKey(row.sessionKey)) {
      continue;
    }
    if (!prunedSessions.has(row.sessionId) || row.sessionFile) {
      prunedSessions.set(row.sessionId, row.sessionFile);
    }
    keys.push(row.sessionKey);
  }
  return { keys, prunedSessions: [...prunedSessions.entries()] };
}

/**
 * Compared as sets, because the OLD order was never defined. `dbReadAllEntries`
 * issues `WHERE agent_id = ?` with no `ORDER BY`, so SQLite returned primary-key
 * order on a small namespace and `idx_sessions_updated_at` order on a larger
 * one -- this suite reproduced that flip between its 13-row case and its
 * 2,000-row one. Deleting by an order the planner chose was never meaningful;
 * what has to be identical is WHICH sessions go, and what the archive step is
 * handed. The new selection's own order is fixed (`session_key ASC`) and pinned
 * separately below.
 */
function sorted(selection: Selection): Selection {
  return {
    keys: selection.keys.toSorted(),
    prunedSessions: selection.prunedSessions.toSorted((a, b) =>
      String(a[0]).localeCompare(String(b[0])),
    ),
  };
}

describe("the cron reaper selects the same sessions it always did", () => {
  let tmpDir = "";
  let storePath = "";
  const now = 1_760_000_000_000;
  const cutoff = now - 24 * 3_600_000;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "reaper-equivalence-"));
    storePath = path.join(
      tmpDir,
      "agents",
      "main",
      "sessions",
      "sessions.json",
    );
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    clearSessionStoreCacheForTest();
  });

  afterEach(() => {
    clearSessionStoreCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function seed(
    entries: Array<{
      key: string;
      sessionId?: string;
      sessionFile?: string;
      updatedAt: number;
    }>,
  ): Promise<void> {
    for (const row of entries) {
      await upsertSessionStoreEntry({
        storePath,
        sessionKey: row.key,
        entry: {
          ...(row.sessionId === undefined ? {} : { sessionId: row.sessionId }),
          ...(row.sessionFile === undefined
            ? {}
            : { sessionFile: row.sessionFile }),
          updatedAt: row.updatedAt,
        } as never,
      });
    }
  }

  it("agrees on a store holding every shape the sweep has to tell apart", async () => {
    await seed([
      // Expired run sessions -- selected.
      {
        key: "agent:main:cron:job1:run:aaa",
        sessionId: "s-aaa",
        sessionFile: "/t/aaa.jsonl",
        updatedAt: now - 25 * 3_600_000,
      },
      {
        key: "agent:main:cron:job1:run:bbb",
        sessionId: "s-bbb",
        updatedAt: now - 100 * 3_600_000,
      },
      {
        key: "agent:main:cron:job2:run:ccc",
        sessionId: "s-ccc",
        sessionFile: "/t/ccc.jsonl",
        updatedAt: 0,
      },
      // Two expired runs sharing one sessionId, only the later carrying a file:
      // the archive map must keep the file, whichever order the rows arrive in.
      {
        key: "agent:main:cron:job3:run:ddd",
        sessionId: "s-shared",
        updatedAt: now - 30 * 3_600_000,
      },
      {
        key: "agent:main:cron:job3:run:eee",
        sessionId: "s-shared",
        sessionFile: "/t/shared.jsonl",
        updatedAt: now - 29 * 3_600_000,
      },
      // A run with no sessionId at all -- the old map keyed it as undefined.
      {
        key: "agent:main:cron:job4:run:fff",
        sessionFile: "/t/fff.jsonl",
        updatedAt: now - 40 * 3_600_000,
      },
      // Not expired.
      {
        key: "agent:main:cron:job1:run:ggg",
        sessionId: "s-ggg",
        updatedAt: now - 1 * 3_600_000,
      },
      // Exactly at the cutoff: `<` excludes it, and must go on excluding it.
      {
        key: "agent:main:cron:job1:run:hhh",
        sessionId: "s-hhh",
        updatedAt: cutoff,
      },
      // Base cron session, not a run -- never swept.
      { key: "agent:main:cron:job1", sessionId: "s-base", updatedAt: 0 },
      // Keys the LIKE pre-filter deliberately over-selects, and the predicate
      // then rejects. If the SQL ever became the authority these would be the
      // rows that disappeared.
      {
        key: "agent:main:slack:cron:job:run:uuid",
        sessionId: "s-slackish",
        updatedAt: 0,
      },
      {
        key: "agent:main:cron:job1:run:iii:extra",
        sessionId: "s-toodeep",
        updatedAt: 0,
      },
      // Ordinary sessions, old, untouched.
      { key: "agent:main:telegram:dm:123", sessionId: "s-dm", updatedAt: 0 },
      { key: "agent:main:webchat:dm:456", sessionId: "s-web", updatedAt: 0 },
    ]);

    const before = selectTheOldWay(storePath, cutoff);
    const after = selectTheNewWay(storePath, cutoff);

    expect(sorted(after)).toEqual(sorted(before));
    // Pinned explicitly too, so a change that broke BOTH sides identically
    // still fails here rather than agreeing with itself.
    expect(after.keys).toEqual([
      "agent:main:cron:job1:run:aaa",
      "agent:main:cron:job1:run:bbb",
      "agent:main:cron:job2:run:ccc",
      "agent:main:cron:job3:run:ddd",
      "agent:main:cron:job3:run:eee",
      "agent:main:cron:job4:run:fff",
    ]);
    expect(after.prunedSessions).toEqual([
      ["s-aaa", "/t/aaa.jsonl"],
      ["s-bbb", undefined],
      ["s-ccc", "/t/ccc.jsonl"],
      ["s-shared", "/t/shared.jsonl"],
      [undefined, "/t/fff.jsonl"],
    ]);
  });

  /**
   * The one case where the old answer depended on the planner's order, named
   * rather than reproduced: two expired runs, one sessionId, two transcript
   * files. The new selection is `session_key ASC`, so the LAST key wins, always.
   */
  it("breaks the two-files-one-session tie deterministically now", async () => {
    await seed([
      {
        key: "agent:main:cron:job9:run:zzz",
        sessionId: "s-tie",
        sessionFile: "/t/zzz.jsonl",
        updatedAt: now - 30 * 3_600_000,
      },
      {
        key: "agent:main:cron:job9:run:aaa",
        sessionId: "s-tie",
        sessionFile: "/t/aaa.jsonl",
        updatedAt: now - 31 * 3_600_000,
      },
    ]);

    const after = selectTheNewWay(storePath, cutoff);

    expect(after.keys).toEqual([
      "agent:main:cron:job9:run:aaa",
      "agent:main:cron:job9:run:zzz",
    ]);
    expect(after.prunedSessions).toEqual([["s-tie", "/t/zzz.jsonl"]]);
  });

  it("agrees on an empty selection, and reads nothing to say so", async () => {
    await seed([
      {
        key: "agent:main:cron:job1:run:ggg",
        sessionId: "s-ggg",
        updatedAt: now,
      },
    ]);

    const readAll = vi.spyOn(sessionsDb, "dbReadAllEntries");
    try {
      expect(selectTheNewWay(storePath, cutoff)).toEqual({
        keys: [],
        prunedSessions: [],
      });
      expect(readAll).not.toHaveBeenCalled();
    } finally {
      readAll.mockRestore();
    }
  });

  it("sweeps for real without reading the whole store, and deletes exactly the selection", async () => {
    resetReaperThrottle();
    const logged: unknown[] = [];
    const log: Logger = {
      debug: (...args: unknown[]) => logged.push(args),
      info: () => {},
      warn: () => {},
      error: () => {},
    } as unknown as Logger;

    await seed([
      {
        key: "agent:main:cron:job1:run:old",
        sessionId: "s-old",
        updatedAt: now - 25 * 3_600_000,
      },
      {
        key: "agent:main:cron:job1:run:new",
        sessionId: "s-new",
        updatedAt: now - 1 * 3_600_000,
      },
      { key: "agent:main:webchat:dm:1", sessionId: "s-web", updatedAt: 0 },
    ]);

    // Dry run first: it must say what it would take and take nothing, so the
    // same question can be asked of a live instance before it is answered.
    const dry = await sweepCronRunSessions({
      sessionStorePath: storePath,
      nowMs: now,
      log,
      force: true,
      dryRun: true,
    });
    expect(dry).toEqual({ swept: true, pruned: 0 });
    expect(
      loadSessionStore(storePath, "test")["agent:main:cron:job1:run:old"],
    ).toBeDefined();

    resetReaperThrottle();
    const readAll = vi.spyOn(sessionsDb, "dbReadAllEntries");
    let result;
    try {
      result = await sweepCronRunSessions({
        sessionStorePath: storePath,
        cronConfig: { sessionRetentionApply: true },
        nowMs: now,
        log,
        force: true,
      });
      expect(readAll).not.toHaveBeenCalled();
    } finally {
      readAll.mockRestore();
    }

    expect(result).toEqual({ swept: true, pruned: 1 });
    const after = loadSessionStore(storePath, "test");
    expect(after["agent:main:cron:job1:run:old"]).toBeUndefined();
    expect(after["agent:main:cron:job1:run:new"]).toBeDefined();
    expect(after["agent:main:webchat:dm:1"]).toBeDefined();
  });

  /**
   * Dry run is the DEFAULT for this release, not an option the caller has to
   * remember. `force: true` skips the throttle and nothing else: without
   * `cron.sessionRetentionApply` the sweep reports what it would take and takes
   * none of it.
   */
  it("deletes nothing at all without the apply knob, however it is called", async () => {
    resetReaperThrottle();
    const log = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    } as unknown as Logger;

    await seed([
      { key: "agent:main:cron:job1:run:old", sessionId: "s-old", updatedAt: 0 },
      { key: "agent:main:webchat:dm:1", sessionId: "s-web", updatedAt: now },
    ]);

    const result = await sweepCronRunSessions({
      sessionStorePath: storePath,
      nowMs: now,
      log,
      force: true,
    });

    expect(result).toEqual({ swept: true, pruned: 0 });
    expect(
      loadSessionStore(storePath, "test")["agent:main:cron:job1:run:old"],
    ).toBeDefined();
  });

  /**
   * The fence the operator asked for by name. Every other key shape a tenant
   * holds, against every retention value including zero, and none of them is
   * ever a candidate.
   *
   * Retention 0 is the interesting one. It puts the cutoff at `now`, so EVERY
   * row in the store is older than it and the only thing standing between the
   * sweep and the whole namespace is the key predicate. If that predicate is
   * ever loosened, this is the test that fails.
   */
  it("selects no other session shape, at any retention including zero", async () => {
    const others = [
      "agent:main:main",
      "agent:main:webchat:dm:abc",
      "agent:main:telegram:dm:123",
      "agent:main:telegram:group:-100123",
      "agent:main:discord:thread:99",
      "agent:main:slack:channel:C123",
      "agent:passthrough:passthrough:abc-123",
      "agent:main:subagent:worker:child-one",
      "agent:main:acp:session:abc",
      "agent:main:teammate:bob",
      "agent:main:flowdown:step:3",
      "agent:main:job:worker:7",
      "agent:main:cron:job1",
      "agent:main:cron:job1:run",
      "agent:main:cron:job1:run:aaa:extra",
      "agent:main:slack:cron:job:run:uuid",
      "global",
      "unknown",
    ];
    await seed(
      others.map((key, index) => ({
        key,
        sessionId: `s-${index}`,
        updatedAt: 0,
      })),
    );

    for (const retentionMs of [
      0,
      1,
      3_600_000,
      24 * 3_600_000,
      365 * 86_400_000,
    ]) {
      const selection = selectTheNewWay(storePath, now - retentionMs);
      expect(selection.keys).toEqual([]);
      // And the old implementation agreed, on the same fixture, for each value.
      expect(sorted(selectTheOldWay(storePath, now - retentionMs))).toEqual(
        sorted(selection),
      );
    }

    // A real cron run in the same store IS taken, so the test above is not
    // passing because the selection is broken and finds nothing at all.
    await seed([
      {
        key: "agent:main:cron:job1:run:real",
        sessionId: "s-real",
        updatedAt: 0,
      },
    ]);
    expect(selectTheNewWay(storePath, now).keys).toEqual([
      "agent:main:cron:job1:run:real",
    ]);
  });

  it("refuses the pass outright when the selection is too large to be believable", async () => {
    resetReaperThrottle();
    const errors: unknown[] = [];
    const log = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (...args: unknown[]) => errors.push(args),
    } as unknown as Logger;

    // 300 cron runs, all expired, in a namespace of 400: past the 25% ceiling
    // AND past the 200-row floor that arms it.
    const rows: Array<{ key: string; sessionId: string; updatedAt: number }> =
      [];
    for (let i = 0; i < 300; i++) {
      rows.push({
        key: `agent:main:cron:job1:run:${String(i).padStart(3, "0")}`,
        sessionId: `s-run-${i}`,
        updatedAt: 0,
      });
    }
    for (let i = 0; i < 100; i++) {
      rows.push({
        key: `agent:main:webchat:dm:${i}`,
        sessionId: `s-live-${i}`,
        updatedAt: now,
      });
    }
    await seed(rows);

    const result = await sweepCronRunSessions({
      sessionStorePath: storePath,
      cronConfig: { sessionRetentionApply: true },
      nowMs: now,
      log,
      force: true,
    });

    expect(result).toEqual({ swept: false, pruned: 0 });
    expect(errors).toHaveLength(1);
    // Nothing was touched.
    const after = loadSessionStore(storePath, "test");
    expect(Object.keys(after)).toHaveLength(400);
  });

  /**
   * The floor under the fraction wire, pinned. A small store whose cron runs are
   * legitimately a large share of it must still be swept; refusing forever is
   * its own kind of failure.
   */
  it("still sweeps a small store where the expired runs are most of it", async () => {
    resetReaperThrottle();
    const errors: unknown[] = [];
    const log = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (...args: unknown[]) => errors.push(args),
    } as unknown as Logger;

    await seed([
      { key: "agent:main:cron:job1:run:a", sessionId: "s-a", updatedAt: 0 },
      { key: "agent:main:cron:job1:run:b", sessionId: "s-b", updatedAt: 0 },
      { key: "agent:main:main", sessionId: "s-main", updatedAt: now },
      { key: "agent:main:webchat:dm:1", sessionId: "s-web", updatedAt: now },
    ]);

    const result = await sweepCronRunSessions({
      sessionStorePath: storePath,
      cronConfig: { sessionRetentionApply: true },
      nowMs: now,
      log,
      force: true,
    });

    expect(errors).toEqual([]);
    expect(result).toEqual({ swept: true, pruned: 2 });
    const after = loadSessionStore(storePath, "test");
    expect(Object.keys(after).toSorted()).toEqual([
      "agent:main:main",
      "agent:main:webchat:dm:1",
    ]);
  });

  it("never reads the whole store, at a size where that is the whole point", async () => {
    // 2,000 rows of which 40 expire. The old selection deserialised all 2,000;
    // the new one touches 40 and parses no blob at all.
    const rows: Array<{ key: string; sessionId: string; updatedAt: number }> =
      [];
    for (let i = 0; i < 1_960; i++) {
      rows.push({
        key: `agent:main:webchat:dm:${i}`,
        sessionId: `s-live-${i}`,
        updatedAt: now,
      });
    }
    for (let i = 0; i < 40; i++) {
      rows.push({
        key: `agent:main:cron:sweeper:run:${String(i).padStart(4, "0")}`,
        sessionId: `s-dead-${i}`,
        updatedAt: now - (25 + i) * 3_600_000,
      });
    }
    await seed(rows);

    const expected = selectTheOldWay(storePath, cutoff);
    expect(expected.keys).toHaveLength(40);

    const readAll = vi.spyOn(sessionsDb, "dbReadAllEntries");
    try {
      const actual = selectTheNewWay(storePath, cutoff);
      expect(sorted(actual)).toEqual(sorted(expected));
      expect(readAll).not.toHaveBeenCalled();
    } finally {
      readAll.mockRestore();
    }
  });
});
