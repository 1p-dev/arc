import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SearchIndexerConfig } from "../config.js";
import {
  CURRENT_INDEX_VERSION,
  ensureSchema,
  openDatabase,
  readIndexVersion,
  type Database,
} from "../db.js";
import {
  GatewayReaderHttpError,
  type GatewayHistoryReader,
  type SessionCatalogEntry,
  type SessionCompactionReport,
  type SessionHistoryItem,
  type SessionHistoryPage,
  type SkippedSessionReport,
} from "../gateway-client.js";
import { createServer, toFtsQuery } from "../server.js";
import { SESSION_SCOPE_FULL_CATALOG_CURSOR_SOURCE } from "../session-sync.js";
import {
  WORKSPACE_CONTENT_VERSION,
  WORKSPACE_CONTENT_VERSION_CURSOR,
} from "../sources/workspace-content.js";
import { readMetaCursorValue, readSyncCursor } from "../tracking.js";

const tempDirs = new Set<string>();

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

describe("gateway-backed streaming reindex", () => {
  it("rebuilds for an old index version only against a gateway that marks unsearchable rows, whichever rolled first", async () => {
    // On a tenant the gateway and the indexer roll in no fixed order. A v6
    // rebuild that read an older gateway would record 6 and keep the per-turn
    // context rows it exists to drop, with nothing left to rebuild them.
    const fixture = createFixture();
    fixture.reader.addSession("agent:main:alpha", [
      historyItem(1, "entry-1", "user", "find the lighthouse", 1_700_000_000_001, 1),
    ]);
    fixture.reader.searchableMarks = false;
    fixture.db.pragma("user_version = 5");
    try {
      await expect(fixture.server.runFullReindex()).rejects.toThrow("gateway_lacks_searchable_marks");
      expect(readIndexVersion(fixture.db)).toBe(5);
      expect(fixture.reader.historyCalls).toEqual([]);
      // The hourly tick promotes itself to the owed rebuild, and waits too.
      await expect(fixture.server.runDeltaReindex()).rejects.toThrow("gateway_lacks_searchable_marks");
      expect(readIndexVersion(fixture.db)).toBe(5);

      // The gateway rolls: the next attempt rebuilds and records the version.
      fixture.reader.searchableMarks = true;
      await fixture.server.runDeltaReindex();
      expect(readIndexVersion(fixture.db)).toBe(CURRENT_INDEX_VERSION);
      expect(messageCount(fixture.db, "agent:main:alpha")).toBe(1);

      // Once on the current version, an operator's forced rebuild is not held
      // back by a gateway that says nothing about marks.
      fixture.reader.searchableMarks = false;
      await fixture.server.runFullReindex();
      expect(readIndexVersion(fixture.db)).toBe(CURRENT_INDEX_VERSION);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("deletes a stored row the read no longer builds, in the chat's own lineage (mai: v6 kept 23,093 of them)", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("agent:main:alpha", [
      historyItem(1, "entry-1", "user", "find the lighthouse"),
      historyItem(2, "ctx-2", "user", "[system] ## Component versions"),
      historyItem(3, "entry-3", "assistant", "the lighthouse is here"),
    ]);
    try {
      // Indexed before the gateway marked anything: all three rows stored.
      await fixture.server.runFullReindex();
      expect(messageCount(fixture.db, "agent:main:alpha")).toBe(3);

      // The gateway now marks the context block, and the index says 6, as on
      // mai after roll 66: the owed rebuild must drop the row, not only stop
      // building it. Same session, same lineage, seq inside the range.
      fixture.reader.servedItems.set("agent:main:alpha", (item) =>
        item.__playerOne && (item.__playerOne as { id?: string }).id === "ctx-2"
          ? { ...item, __playerOne: { ...(item.__playerOne as object), speaker: "system", searchable: false } }
          : item,
      );
      fixture.db.pragma("user_version = 6");
      await fixture.server.runDeltaReindex();

      expect(readIndexVersion(fixture.db)).toBe(CURRENT_INDEX_VERSION);
      const seqs = fixture.db.prepare(
        `SELECT seq FROM search_documents
          WHERE type = 'session_message' AND session_key = 'agent:main:alpha'
          ORDER BY seq`,
      ).all().map((row) => (row as { seq: number }).seq);
      expect(seqs).toEqual([1, 3]);

      // An ordinary read later, past the stored cursor, leaves the rows it did not read alone.
      fixture.reader.addSession("agent:main:alpha", [
        historyItem(1, "entry-1", "user", "find the lighthouse"),
        historyItem(2, "ctx-2", "user", "[system] ## Component versions"),
        historyItem(3, "entry-3", "assistant", "the lighthouse is here"),
        historyItem(4, "entry-4", "user", "thanks"),
      ], { rev: "rev-2" });
      await fixture.server.runDeltaReindex();
      const after = fixture.db.prepare(
        `SELECT seq FROM search_documents
          WHERE type = 'session_message' AND session_key = 'agent:main:alpha'
          ORDER BY seq`,
      ).all().map((row) => (row as { seq: number }).seq);
      expect(after).toEqual([1, 3, 4]);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("indexes v4 message locators and reports while skipping markers and tool output", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("agent:main:alpha", [
      historyItem(1, "entry-1", "user", "find the lighthouse", 1_700_000_000_001, 4),
      historyItem(2, "entry-2", "toolResult", "large machine output", 1_700_000_000_002, 4),
      historyItem(3, "marker-3", "system", "synthetic", 1_700_000_000_003, 4, "compaction"),
      historyItem(4, "entry-4", "assistant", "the lighthouse is here", 1_700_000_000_004, 4),
    ], { title: "Harbour notes" });
    fixture.reader.setReports("agent:main:alpha", [report("agent:main:alpha", "op-1")]);

    try {
      const result = await fixture.server.runFullReindex();

      expect(result.indexed).toBeGreaterThan(0);
      expect(readIndexVersion(fixture.db)).toBe(CURRENT_INDEX_VERSION);
      const messages = fixture.db.prepare(
        `SELECT doc_id, session_key, lineage, seq, entry_id, entry_ts, turn_no,
                chunk_no, chunk_count, title
           FROM search_documents
          WHERE type = 'session_message'
          ORDER BY seq`,
      ).all();
      expect(messages).toEqual([
        expect.objectContaining({
          doc_id: "session_message:agent:main:alpha:lineage-1:1:c0",
          session_key: "agent:main:alpha",
          lineage: "lineage-1",
          seq: 1,
          entry_id: "entry-1",
          entry_ts: 1_700_000_000_001,
          turn_no: 4,
          chunk_no: 0,
          chunk_count: 1,
          title: "Harbour notes",
        }),
        expect.objectContaining({ seq: 4, entry_id: "entry-4" }),
      ]);
      const indexedReport = fixture.db.prepare(
        `SELECT doc_id, entry_id, entry_ts, turn_no, tags
           FROM search_documents WHERE type = 'compaction_report'`,
      ).get();
      expect(indexedReport).toEqual(expect.objectContaining({
        doc_id: "compaction_report:agent:main:alpha:op-1",
        entry_id: "compact-1",
        entry_ts: null,
        turn_no: 8,
        tags: JSON.stringify(["compaction_report"]),
      }));
    } finally {
      fixture.close();
    }
  });

  it("publishes progress on the run row while a full reindex is still sweeping", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    fixture.reader.addSession("session:one", [historyItem(1, "one-1", "user", "first")]);
    fixture.reader.addSession("session:two", [historyItem(1, "two-1", "user", "second")]);
    const pause = fixture.reader.pauseCatalogCursorOnce("1");

    try {
      const run = fixture.server.runFullReindex();
      await pause.entered;

      // Parked between catalogue pages: session:one is indexed, session:two is not.
      // A caller polling here must be able to tell a working run from a wedged one.
      const status = await getJson(fixture.server, "/admin/status");
      const running = (status.runs as { recent: Array<Record<string, unknown>> }).recent
        .find((row) => row.status === "running");
      expect(running).toBeDefined();
      expect(running?.processedCount).toBeGreaterThan(0);
      expect(running?.progressAt).toEqual(expect.any(String));

      pause.release();
      await run;

      const finished = await getJson(fixture.server, "/admin/status");
      const done = (finished.runs as { latest: Record<string, unknown> }).latest;
      expect(done.status).toBe("done");
      expect(Number(done.processedCount)).toBeGreaterThanOrEqual(Number(running?.processedCount));
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("skips unchanged history and resumes an append from the last durable seq", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("session:a", [
      historyItem(1, "a-1", "user", "first"),
      historyItem(2, "a-2", "assistant", "second"),
    ]);
    try {
      await fixture.server.runFullReindex();
      const historyCallsAfterFull = fixture.reader.historyCalls.length;

      const unchanged = await fixture.server.runDeltaReindex();
      expect(unchanged.skipped).toBe(true);
      expect(fixture.reader.historyCalls).toHaveLength(historyCallsAfterFull);

      fixture.reader.append("session:a", historyItem(3, "a-3", "user", "third"));
      await fixture.server.runDeltaReindex();
      expect(fixture.reader.historyCalls.at(-1)).toEqual({ sessionKey: "session:a", after: 2 });
      expect(countRows(fixture.db, "type = 'session_message'")).toBe(3);
    } finally {
      fixture.close();
    }
  });

  it("refreshes every message title when the catalogue title changes without a new rev", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("session:rename", [
      historyItem(1, "rename-1", "user", "first"),
      historyItem(2, "rename-2", "assistant", "second"),
    ], { title: "Old title" });
    try {
      await fixture.server.runFullReindex();
      fixture.reader.rename("session:rename", "New title");

      await fixture.server.runDeltaReindex();

      expect(fixture.reader.historyCalls.at(-1)).toEqual({
        sessionKey: "session:rename",
        after: 0,
      });
      expect(fixture.db.prepare(
        `SELECT DISTINCT title, session_title
           FROM search_documents
          WHERE type = 'session_message' AND session_key = 'session:rename'`,
      ).all()).toEqual([{ title: "New title", session_title: "New title" }]);
    } finally {
      fixture.close();
    }
  });

  it("re-reads a chat from the start when the runtime starts calling it public, so every row carries the flag", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("session:public", [
      historyItem(1, "public-1", "user", "first"),
      historyItem(2, "public-2", "assistant", "second"),
    ]);
    try {
      await fixture.server.runFullReindex();
      expect(
        fixture.db.prepare("SELECT DISTINCT public_chat FROM search_documents WHERE session_key = 'session:public'").all(),
      ).toEqual([{ public_chat: 0 }]);
      fixture.reader.markPublic("session:public");

      await fixture.server.runDeltaReindex();

      expect(fixture.reader.historyCalls.at(-1)).toEqual({ sessionKey: "session:public", after: 0 });
      expect(
        fixture.db.prepare("SELECT DISTINCT public_chat FROM search_documents WHERE session_key = 'session:public'").all(),
      ).toEqual([{ public_chat: 1 }]);
    } finally {
      fixture.close();
    }
  });

  describe("a chat phone calls were held in", () => {
    const CALL = "session:call";
    const OTHER = "session:other";

    /** Two chats indexed before the gateway named a caller's rows; from here on it serves them with their speaker. */
    async function indexedBefore(options: Parameters<typeof createFixture>[0] = { historyPageSize: 10 }) {
      const fixture = createFixture(options);
      for (const key of [CALL, OTHER]) {
        fixture.reader.addSession(key, [1, 2, 3, 4, 5].map((seq) => historyItem(seq, `${key}-${seq}`, "user", `words ${seq}`)));
        serveSpeaker(fixture.reader, key, "operator");
      }
      await fixture.server.runFullReindex();
      for (const key of [CALL, OTHER]) serveSpeaker(fixture.reader, key, "phone_caller");
      fixture.reader.historyCalls.length = 0;
      return fixture;
    }

    function serveSpeaker(reader: FakeGatewayReader, key: string, speaker: string): void {
      reader.servedItems.set(key, (item) => ({
        ...item,
        __playerOne: { ...(item.__playerOne as Record<string, unknown>), speaker },
      }));
    }

    function speakers(db: Database, key: string): unknown[] {
      return db
        .prepare(
          `SELECT message_speaker AS speaker, COUNT(*) AS n FROM search_documents
            WHERE type = 'session_message' AND session_key = ? GROUP BY message_speaker`,
        )
        .all(key);
    }

    it("is read again from the start once, and no other chat is", async () => {
      const fixture = await indexedBefore();
      try {
        fixture.reader.markPhoneCalls(CALL);
        await fixture.server.runDeltaReindex();
        expect(fixture.reader.historyCalls).toEqual([{ sessionKey: CALL, after: 0 }]);
        expect(speakers(fixture.db, CALL)).toEqual([{ speaker: "phone_caller", n: 5 }]);
        expect(speakers(fixture.db, OTHER)).toEqual([{ speaker: "operator", n: 5 }]);

        await fixture.server.runDeltaReindex();
        expect(fixture.reader.historyCalls).toHaveLength(1);

        // A new message is read from where the index is, as in any chat.
        fixture.reader.append(CALL, historyItem(6, "call-6", "user", "words 6"));
        await fixture.server.runDeltaReindex();
        expect(fixture.reader.historyCalls.slice(1)).toEqual([{ sessionKey: CALL, after: 5 }]);
        expect(speakers(fixture.db, CALL)).toEqual([{ speaker: "phone_caller", n: 6 }]);
      } finally {
        fixture.close();
      }
    });

    it("carries on where an interrupted read stopped, and is done only at the end", async () => {
      const fixture = await indexedBefore({ historyPageSize: 2 });
      const cursor = () =>
        JSON.parse(readSyncCursor(fixture.db, `session:${CALL}`)?.value ?? "{}") as Record<string, unknown>;
      try {
        fixture.reader.markPhoneCalls(CALL);
        const read = fixture.reader.readHistoryPage.bind(fixture.reader);
        fixture.reader.readHistoryPage = async (key, after) => {
          if (after === 2) throw connectionRefused();
          return await read(key, after);
        };
        await fixture.server.runDeltaReindex().catch(() => undefined);
        expect(cursor()).toMatchObject({ complete: false, lastSeq: 2 });

        fixture.reader.readHistoryPage = read;
        expireBackoff(fixture.db);
        fixture.reader.historyCalls.length = 0;
        await fixture.server.runDeltaReindex();
        expect(historyCallsFor(fixture.reader, CALL)).toEqual([2, 4]);
        expect(cursor()).toMatchObject({ complete: true, phoneCalls: true });
        expect(speakers(fixture.db, CALL)).toEqual([{ speaker: "phone_caller", n: 5 }]);

        await fixture.server.runDeltaReindex();
        expect(historyCallsFor(fixture.reader, CALL)).toEqual([2, 4]);
      } finally {
        fixture.close();
      }
    });

    it("keeps its mark through a pass that does not name it, new messages included", async () => {
      const fixture = await indexedBefore();
      try {
        fixture.reader.markPhoneCalls(CALL);
        await fixture.server.runDeltaReindex();
        fixture.reader.historyCalls.length = 0;

        // The gateway cannot read its call records for a while, and a message comes in meanwhile.
        fixture.reader.unmarkPhoneCalls(CALL);
        fixture.reader.append(CALL, historyItem(6, "call-6", "user", "words 6"));
        await fixture.server.runDeltaReindex();
        fixture.reader.markPhoneCalls(CALL);
        await fixture.server.runDeltaReindex();
        expect(fixture.reader.historyCalls).toEqual([{ sessionKey: CALL, after: 5 }]);
      } finally {
        fixture.close();
      }
    });

    it("is not read again, nor marked, while the gateway does not name it", async () => {
      const fixture = await indexedBefore();
      try {
        // An older gateway, or one that cannot read its call records, sends no field.
        await fixture.server.runDeltaReindex();
        expect(fixture.reader.historyCalls).toEqual([]);
        expect(JSON.parse(readSyncCursor(fixture.db, `session:${CALL}`)?.value ?? "{}")).not.toHaveProperty("phoneCalls");
        // It stays owed: the first pass that names the chat reads it.
        fixture.reader.markPhoneCalls(CALL);
        await fixture.server.runDeltaReindex();
        expect(fixture.reader.historyCalls).toEqual([{ sessionKey: CALL, after: 0 }]);
      } finally {
        fixture.close();
      }
    });
  });

  it("restarts at seq zero on a lineage rewrite and deletes the old lineage", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("session:rewrite", [
      historyItem(1, "old-1", "user", "old text"),
      historyItem(2, "old-2", "assistant", "old answer"),
    ]);
    try {
      await fixture.server.runFullReindex();
      fixture.reader.rewrite(
        "session:rewrite",
        "lineage-2",
        [historyItem(1, "new-1", "user", "rewritten text")],
      );

      await fixture.server.runDeltaReindex();

      expect(fixture.reader.historyCalls.at(-1)).toEqual({
        sessionKey: "session:rewrite",
        after: 0,
      });
      expect(fixture.db.prepare(
        `SELECT DISTINCT lineage FROM search_documents
          WHERE type = 'session_message' AND session_key = 'session:rewrite'`,
      ).all()).toEqual([{ lineage: "lineage-2" }]);
      expect(fixture.db.prepare(
        `SELECT entry_id FROM search_documents
          WHERE type = 'session_message' AND session_key = 'session:rewrite'`,
      ).all()).toEqual([{ entry_id: "new-1" }]);
    } finally {
      fixture.close();
    }
  });

  it("converges excluded and disappeared catalogue scopes without a live-session set", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    fixture.reader.addSession("session:excluded", [historyItem(1, "e-1", "user", "hide")]);
    fixture.reader.addSession("session:gone", [historyItem(1, "g-1", "user", "remove")]);
    try {
      await fixture.server.runFullReindex();
      fixture.reader.exclude("session:excluded");
      fixture.reader.remove("session:gone");

      const result = await fixture.server.runDeltaReindex();

      expect(result.deleted).toBeGreaterThan(0);
      expect(countRows(fixture.db, "scope_key LIKE 'session:%'")).toBe(0);
      const excludedCursor = fixture.db.prepare(
        "SELECT cursor_value FROM search_sync_cursors WHERE source = 'session:session:excluded'",
      ).get();
      expect(JSON.parse(String(excludedCursor?.cursor_value))).toEqual(
        expect.objectContaining({ excluded: true, complete: true }),
      );
      expect(fixture.db.prepare(
        "SELECT 1 FROM search_sync_cursors WHERE source = 'session:session:gone'",
      ).get()).toBeUndefined();
    } finally {
      fixture.close();
    }
  });

  it("refreshes eventually-consistent reports even when the transcript rev is unchanged", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("session:reports", [historyItem(1, "r-1", "user", "hello")]);
    try {
      await fixture.server.runFullReindex();
      expect(countRows(fixture.db, "type = 'compaction_report'")).toBe(0);

      fixture.reader.setReports("session:reports", [report("session:reports", "late-op")]);
      await fixture.server.runDeltaReindex();
      expect(countRows(fixture.db, "type = 'compaction_report'")).toBe(1);

      fixture.reader.setReports("session:reports", []);
      await fixture.server.runDeltaReindex();
      expect(countRows(fixture.db, "type = 'compaction_report'")).toBe(0);
    } finally {
      fixture.close();
    }
  });

  it("does not re-read reports when the catalog says they have not moved", async () => {
    // #518: the "nothing changed" path fetched /sessions/<key>/reports for EVERY
    // session on EVERY pass, because reports had no revision to compare. That made
    // the hourly delta O(corpus) round trips — 20 minutes of runtime main-thread
    // work per hour on a 6,317-session tenant, whatever had actually changed.
    const fixture = createFixture();
    fixture.reader.addSession("session:quiet", [historyItem(1, "q-1", "user", "settled")]);
    fixture.reader.setReports("session:quiet", [report("session:quiet", "op-1")]);
    try {
      await fixture.server.runFullReindex();
      expect(countRows(fixture.db, "type = 'compaction_report'")).toBe(1);

      fixture.reader.reportCalls.length = 0;
      await fixture.server.runDeltaReindex();
      await fixture.server.runDeltaReindex();

      // Nothing changed across two passes, so the reports endpoint is never asked.
      expect(fixture.reader.reportCalls).toEqual([]);
      // ...and the rows it would have refreshed are still there.
      expect(countRows(fixture.db, "type = 'compaction_report'")).toBe(1);
    } finally {
      fixture.close();
    }
  });

  it("re-reads reports as soon as the catalog revision moves", async () => {
    // The control for the test above: skipping is only safe if a real change is
    // still picked up on the very next pass.
    const fixture = createFixture();
    fixture.reader.addSession("session:busy", [historyItem(1, "b-1", "user", "settled")]);
    try {
      await fixture.server.runFullReindex();
      fixture.reader.reportCalls.length = 0;

      fixture.reader.setReports("session:busy", [report("session:busy", "op-late")]);
      await fixture.server.runDeltaReindex();

      expect(fixture.reader.reportCalls).toEqual(["session:busy"]);
      expect(countRows(fixture.db, "type = 'compaction_report'")).toBe(1);
    } finally {
      fixture.close();
    }
  });

  it("retries a failed report refresh on the next pass instead of banking the revision", async () => {
    // Banking a revision the rows were NOT built from would strand the session:
    // the transcript rev never moves for a settled session, so nothing would ever
    // ask for its reports again.
    const fixture = createFixture();
    fixture.reader.addSession("session:flaky", [historyItem(1, "f-1", "user", "settled")]);
    try {
      await fixture.server.runFullReindex();

      fixture.reader.setReports("session:flaky", [report("session:flaky", "op-1")]);
      fixture.reader.failReportsFor = "session:flaky";
      await fixture.server.runDeltaReindex();
      expect(countRows(fixture.db, "type = 'compaction_report'")).toBe(0);

      fixture.reader.failReportsFor = undefined;
      fixture.reader.reportCalls.length = 0;
      await fixture.server.runDeltaReindex();

      expect(fixture.reader.reportCalls).toEqual(["session:flaky"]);
      expect(countRows(fixture.db, "type = 'compaction_report'")).toBe(1);
    } finally {
      fixture.close();
    }
  });

  it("still refreshes reports, and says so, when the gateway sends no reportsRev", async () => {
    // An older or degraded runtime must cost us the optimisation, never the
    // reports. A missing field that throws is how full reindex died silently for
    // twelve days on 2026-08-04.
    const fixture = createFixture();
    fixture.reader.addSession("session:norev", [historyItem(1, "n-1", "user", "settled")]);
    fixture.reader.setReports("session:norev", [report("session:norev", "op-1")]);
    fixture.reader.dropReportsRev = true;
    try {
      await fixture.server.runFullReindex();
      fixture.reader.reportCalls.length = 0;

      const result = await fixture.server.runDeltaReindex();

      expect(result.ok).toBe(true);
      expect(fixture.reader.reportCalls).toEqual(["session:norev"]);
      expect(countRows(fixture.db, "type = 'compaction_report'")).toBe(1);
      const run = fixture.db.prepare(
        "SELECT error_text FROM search_sync_runs ORDER BY started_at DESC LIMIT 1",
      ).get() as { error_text: string | null };
      expect(run.error_text).toContain("catalog_reports_rev_missing");
    } finally {
      fixture.close();
    }
  });

  it("finishes a full reindex past a skipped report row and names it in the run summary", async () => {
    // Regression for report_entry_id_invalid (shakedown-20260816-2000): one
    // unparseable report row aborted the entire full reindex, leaving the
    // recovery path for the whole index unavailable.
    const fixture = createFixture();
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "clean session")]);
    fixture.reader.setReports("session:a", [report("session:a", "op-good")]);
    fixture.reader.addSession("session:b", [historyItem(1, "b-1", "user", "session with bad row")]);
    fixture.reader.setSkippedReports("session:b", [
      { ref: "op-bad", reason: "report_body_invalid" },
    ]);
    try {
      const result = await fixture.server.runFullReindex();

      expect(result.ok).toBe(true);
      expect(countRows(fixture.db, "type = 'compaction_report'")).toBe(1);
      expect(countRows(fixture.db, "type = 'session_message'")).toBe(2);
      const run = fixture.db.prepare(
        "SELECT status, error_count, error_text FROM search_sync_runs ORDER BY started_at DESC LIMIT 1",
      ).get() as { status: string; error_count: number; error_text: string };
      expect(run.status).toBe("done");
      expect(run.error_count).toBe(1);
      expect(run.error_text).toContain(
        "compaction_report_skipped:session:b:op-bad:report_body_invalid",
      );
    } finally {
      fixture.close();
    }
  });

  it("finishes a full reindex when one session's reports endpoint fails outright", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "clean session")]);
    fixture.reader.setReports("session:a", [report("session:a", "op-good")]);
    fixture.reader.addSession("session:b", [historyItem(1, "b-1", "user", "reports endpoint down")]);
    fixture.reader.failReportsFor = "session:b";
    try {
      const result = await fixture.server.runFullReindex();

      expect(result.ok).toBe(true);
      // The failing session still indexes its transcript; only its report
      // refresh is skipped and named.
      expect(countRows(fixture.db, "type = 'session_message'")).toBe(2);
      expect(countRows(fixture.db, "type = 'compaction_report'")).toBe(1);
      const run = fixture.db.prepare(
        "SELECT status, error_count, error_text FROM search_sync_runs ORDER BY started_at DESC LIMIT 1",
      ).get() as { status: string; error_count: number; error_text: string };
      expect(run.status).toBe("done");
      expect(run.error_count).toBe(1);
      expect(run.error_text).toContain("reports_refresh_failed:session:b:");
    } finally {
      fixture.close();
    }
  });

  it("finishes a full reindex past a session whose history the gateway cannot serve", async () => {
    // Live host, 0.3.162 to 0.3.245: the catalogue listed `agent:team-miles`, the
    // history route answered 404 for it, and every full run died there, so the
    // index never converged. The gone session is named in the run summary and
    // the sweep carries on.
    const fixture = createFixture();
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "clean session")]);
    fixture.reader.addSession("session:b", [historyItem(1, "b-1", "user", "history route 404s")]);
    fixture.reader.addSession("session:c", [historyItem(1, "c-1", "user", "after the gone one")]);
    fixture.reader.historyGoneFor = "session:b";
    try {
      const result = await fixture.server.runFullReindex();

      expect(result.ok).toBe(true);
      expect(countRows(fixture.db, "type = 'session_message'")).toBe(2);
      const run = fixture.db.prepare(
        "SELECT status, error_count, error_text FROM search_sync_runs ORDER BY started_at DESC LIMIT 1",
      ).get() as { status: string; error_count: number; error_text: string };
      expect(run.status).toBe("done");
      expect(run.error_count).toBe(1);
      expect(run.error_text).toContain("session_history_gone:session:b");
    } finally {
      fixture.close();
    }
  });

  it("records a failed HTTP-triggered reindex without an unhandled rejection", async () => {
    // The POST handler replies 202 and detaches from the run promise. On mai
    // (2026-08-16) a mid-run runtime restart aborted the run and the leaked
    // rejection crashed the whole indexer process.
    const fixture = createFixture({ catalogPageSize: 1 });
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "first")]);
    fixture.reader.addSession("session:b", [historyItem(1, "b-1", "user", "second")]);
    fixture.reader.failCatalogCursorOnce = "1";
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await new Promise<void>((resolve) => fixture.server.listen(0, "127.0.0.1", resolve));
      const address = fixture.server.address();
      if (!address || typeof address === "string") throw new Error("test server has no port");

      const response = await fetch(
        `http://127.0.0.1:${address.port}/admin/reindex/full`,
        { method: "POST" },
      );
      expect(response.status).toBe(202);
      const { runId } = await response.json() as { runId: string };

      const runRow = () => fixture.db.prepare(
        "SELECT status, error_text FROM search_sync_runs WHERE id = ?",
      ).get(runId) as { status: string; error_text: string | null } | undefined;
      while (runRow()?.status !== "failed") {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // Give a leaked rejection its chance to surface before asserting.
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(runRow()?.error_text).toBe("catalog_interrupted");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await new Promise((resolve) => fixture.server.close(() => resolve(undefined)));
      fixture.close();
    }
  });

  it("reports every run's outcome through onReindexRunFinished and exposes isReindexRunning", async () => {
    // The full-sweep retry scheduler (#424) is fed by this hook; without it a
    // failed sweep waits up to an hour for the periodic tick to resume it.
    const fixture = createFixture({ catalogPageSize: 1 });
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "first")]);
    fixture.reader.addSession("session:b", [historyItem(1, "b-1", "user", "second")]);
    const outcomes: Array<{ mode: string; ok: boolean }> = [];
    const observed = createServer({
      config: fixture.config,
      db: fixture.db,
      gatewayReader: fixture.reader,
      onReindexRunFinished: (outcome) => {
        outcomes.push({ mode: outcome.mode, ok: outcome.ok });
        throw new Error("observer failure must not reach the indexer");
      },
    });
    try {
      expect(observed.isReindexRunning()).toBe(false);
      const pause = fixture.reader.pauseCatalogCursorOnce("1");
      const running = observed.runFullReindex();
      await pause.entered;
      expect(observed.isReindexRunning()).toBe(true);
      pause.release();
      await running;
      expect(observed.isReindexRunning()).toBe(false);

      fixture.reader.failCatalogCursorOnce = "1";
      await expect(observed.runFullReindex()).rejects.toThrow("catalog_interrupted");

      expect(outcomes).toEqual([
        { mode: "full", ok: true },
        { mode: "full", ok: false },
      ]);
    } finally {
      fixture.close();
    }
  });

  it("promotes the next delta reconcile to resume an interrupted v4 catalogue sweep", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    for (const key of ["session:a", "session:b", "session:c"]) {
      fixture.reader.addSession(key, [historyItem(1, `${key}-1`, "user", key)]);
    }
    fixture.reader.failCatalogCursorOnce = "1";
    try {
      await expect(fixture.server.runFullReindex()).rejects.toThrow("catalog_interrupted");
      expect(readIndexVersion(fixture.db)).toBe(0);
      expect(fixture.reader.historyCalls.filter((call) => call.sessionKey === "session:a")).toHaveLength(1);
      expect(JSON.parse(String(fixture.db.prepare(
        "SELECT cursor_value FROM search_sync_cursors WHERE source = 'reindex:v4:sessions'",
      ).get()?.cursor_value))).toEqual(expect.objectContaining({ nextCursor: "1" }));

      const resumedServer = createServer({
        config: fixture.config,
        db: fixture.db,
        gatewayReader: fixture.reader,
      });
      await resumedServer.runDeltaReindex();

      expect(fixture.reader.catalogCalls.at(-2)).toBe("1");
      expect(fixture.reader.historyCalls.filter((call) => call.sessionKey === "session:a")).toHaveLength(1);
      expect(countRows(fixture.db, "type = 'session'")).toBe(3);
      expect(readIndexVersion(fixture.db)).toBe(CURRENT_INDEX_VERSION);
      expect(fixture.db.prepare(
        "SELECT 1 FROM search_sync_cursors WHERE source = 'reindex:v4:sessions'",
      ).get()).toBeUndefined();
    } finally {
      fixture.close();
    }
  });

  it("clears each sessions-scope cursor and supports scope-delta-scope sweeps", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "first")]);
    fixture.reader.addSession("session:b", [historyItem(1, "b-1", "user", "second")]);
    try {
      const first = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "sessions",
      });

      expect(first.status).toBe(200);
      expect(readIndexVersion(fixture.db)).toBe(0);
      expect(fixture.db.prepare(
        "SELECT 1 FROM search_sync_cursors WHERE source = ?",
      ).get(SESSION_SCOPE_FULL_CATALOG_CURSOR_SOURCE)).toBeUndefined();
      expect(fixture.db.prepare(
        "SELECT 1 FROM search_sync_cursors WHERE source = 'reindex:v4:sessions'",
      ).get()).toBeUndefined();

      fixture.db.pragma(`user_version = ${CURRENT_INDEX_VERSION}`);
      fixture.reader.append("session:a", historyItem(2, "a-2", "assistant", "changed"));
      await fixture.server.runDeltaReindex();

      const second = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "sessions",
      });

      expect(second.status).toBe(200);
      expect(fixture.reader.catalogCalls).toEqual([
        undefined,
        "1",
        undefined,
        "1",
        undefined,
        "1",
      ]);
      expect(countRows(fixture.db, "type = 'session_message'")).toBe(3);
      expect(fixture.db.prepare(
        "SELECT 1 FROM search_sync_cursors WHERE source = ?",
      ).get(SESSION_SCOPE_FULL_CATALOG_CURSOR_SOURCE)).toBeUndefined();
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("preserves catalogue membership when a point sync interleaves with a sweep", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "first")]);
    fixture.reader.addSession("session:b", [historyItem(1, "b-1", "user", "second")]);
    let releaseGate = (): void => undefined;
    let sweep: Promise<unknown> | undefined;
    try {
      await fixture.server.runFullReindex();
      const gate = fixture.reader.pauseCatalogCursorOnce("1");
      releaseGate = gate.release;
      sweep = fixture.server.runDeltaReindex();
      await gate.entered;

      const point = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "session",
        sessionKey: "session:a",
      });
      expect(point.status).toBe(200);

      gate.release();
      await sweep;

      expect(fixture.reader.exactCalls).toEqual(["session:a"]);
      expect(countRows(fixture.db, "session_key = 'session:a'")).toBeGreaterThan(0);
      expect(countRows(fixture.db, "session_key = 'session:b'")).toBeGreaterThan(0);
    } finally {
      releaseGate();
      await sweep?.catch(() => undefined);
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("exact-confirms and syncs catalogue rows skipped by a mutable page walk", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "first")]);
    fixture.reader.addSession("session:moved", [historyItem(1, "m-1", "user", "old")]);
    try {
      await fixture.server.runFullReindex();
      fixture.reader.append("session:moved", historyItem(2, "m-2", "assistant", "new"));
      fixture.reader.catalogKeys = ["session:a"];

      await fixture.server.runDeltaReindex();

      expect(fixture.reader.exactCalls).toContain("session:moved");
      expect(countRows(
        fixture.db,
        "type = 'session_message' AND session_key = 'session:moved'",
      )).toBe(2);
    } finally {
      fixture.close();
    }
  });

  it("invalidates the session cursor on trash so a same-rev restore rebuilds the scope", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("session:restore", [
      historyItem(1, "restore-1", "user", "restore me"),
    ]);
    try {
      await fixture.server.runFullReindex();
      const historyCallsBeforeTrash = fixture.reader.historyCalls.length;

      const trashed = await postJson(fixture.server, "/ingest/replace", {
        scopeKey: "session:session:restore",
        documents: [],
      });
      expect(trashed.status).toBe(200);
      expect(countRows(fixture.db, "session_key = 'session:restore'")).toBe(0);
      expect(fixture.db.prepare(
        "SELECT 1 FROM search_sync_cursors WHERE source = 'session:session:restore'",
      ).get()).toBeUndefined();

      const restored = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "session",
        sessionKey: "session:restore",
      });

      expect(restored.status).toBe(200);
      expect(fixture.reader.historyCalls).toHaveLength(historyCallsBeforeTrash + 1);
      expect(fixture.reader.historyCalls.at(-1)).toEqual({
        sessionKey: "session:restore",
        after: 0,
      });
      expect(countRows(fixture.db, "session_key = 'session:restore'")).toBeGreaterThan(0);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("keeps generated history reads page-bounded", async () => {
    const fixture = createFixture();
    const generated = new GeneratedReader(2_048, 64, 2_048);
    const server = createServer({ config: fixture.config, db: fixture.db, gatewayReader: generated });
    try {
      const rssBefore = process.memoryUsage().rss;
      await server.runFullReindex();
      const rssGrowth = process.memoryUsage().rss - rssBefore;

      expect(generated.maxItemsReturned).toBeLessThanOrEqual(64);
      expect(generated.historyCalls).toBeGreaterThan(20);
      expect(countRows(fixture.db, "type = 'session_message'")).toBe(2_048);
      expect(rssGrowth).toBeLessThan(160 * 1024 * 1024);
    } finally {
      fixture.close();
    }
  }, 30_000);

  it("returns snake-case locator and chunk fields from search", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("session:search", [
      historyItem(1, "search-entry", "user", "needle locator", 1_700_000_000_111, 9),
    ]);
    try {
      await fixture.server.runFullReindex();
      const hits = await getSearchHits(fixture.server, "needle");
      const hit = hits.find((candidate) => candidate.type === "session_message");
      expect(hit).toEqual(expect.objectContaining({
        session_key: "session:search",
        lineage: "lineage-1",
        seq: 1,
        entry_id: "search-entry",
        entry_ts: 1_700_000_000_111,
        turn_no: 9,
        chunk_no: 0,
        chunk_count: 1,
      }));
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("uses the exact catalogue point lookup for a live session scope request", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("session:point", [historyItem(1, "p-1", "user", "point read")]);
    try {
      const response = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "session",
        sessionKey: "session:point",
      });

      expect(response.status).toBe(200);
      expect(fixture.reader.exactCalls).toEqual(["session:point"]);
      expect(fixture.reader.catalogCalls).toEqual([]);
      expect(countRows(fixture.db, "session_key = 'session:point'")).toBeGreaterThan(0);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });
});

describe("one failing item never aborts a run", () => {
  // The operator's rule (2026-10-15): "make sure search index never aborts on a
  // fail, it should just mark the session as failed to index, and move on ...
  // and not repeat that failed session over and over". On mai one session made
  // every hourly run fail from 08:18 to 15:18 UTC, and every session after it
  // in catalogue order went unindexed for the whole day.

  it("keeps sweeping past a session whose history stalls, and marks it failed", async () => {
    const fixture = createStallFixture();
    try {
      const result = await fixture.server.runFullReindex();

      expect(result.ok).toBe(true);
      expect(readIndexVersion(fixture.db)).toBe(CURRENT_INDEX_VERSION);
      const run = latestRun(fixture.db);
      expect(run.status).toBe("done");
      expect(run.error_count).toBe(1);
      expect(run.error_text).toContain("gateway_history_cursor_did_not_advance:session:b");
      // Sessions on later catalogue pages are still indexed.
      expect(messageCount(fixture.db, "session:a")).toBe(5);
      expect(messageCount(fixture.db, "session:c")).toBe(5);
      // The failed session keeps what it did index, and its cursor never moves
      // past what it could not read, nor claims to be complete.
      expect(messageCount(fixture.db, "session:b")).toBe(2);
      expect(sessionCursor(fixture.db, "session:b")).toEqual(
        expect.objectContaining({ lastSeq: 2, complete: false }),
      );
      const marks = failureRows(fixture.db);
      expect(marks).toEqual([
        expect.objectContaining({
          scope_key: "session:session:b",
          error_code: "gateway_history_cursor_did_not_advance",
          item_rev: "rev-1",
          attempts: 1,
        }),
      ]);
      expect(marks[0]?.first_failed_at).toBe(marks[0]?.last_failed_at);
      expect(backoffMs(marks[0]!)).toBe(HOUR_MS);
    } finally {
      fixture.close();
    }
  });

  it("does not read a failed session again while it is unchanged", async () => {
    const fixture = createStallFixture();
    try {
      await fixture.server.runFullReindex();
      const callsAfterFailure = historyCallsFor(fixture.reader, "session:b").length;
      fixture.reader.reportCalls.length = 0;

      const result = await fixture.server.runDeltaReindex();

      expect(result.ok).toBe(true);
      expect(historyCallsFor(fixture.reader, "session:b")).toHaveLength(callsAfterFailure);
      expect(fixture.reader.reportCalls).not.toContain("session:b");
      const run = latestRun(fixture.db);
      expect(run.status).toBe("done");
      expect(run.error_count).toBe(0);
      expect(failureRows(fixture.db)).toEqual([
        expect.objectContaining({ scope_key: "session:session:b", attempts: 1 }),
      ]);
    } finally {
      fixture.close();
    }
  });

  it("holds a failed session back until its backoff runs out even when it changes, then retries it and clears the mark", async () => {
    const fixture = createStallFixture();
    try {
      await fixture.server.runFullReindex();
      fixture.reader.hiddenSeqs.delete("session:b");
      fixture.reader.append("session:b", historyItem(6, "session:b-6", "user", "session:b message 6"));

      await fixture.server.runDeltaReindex();

      // Changed, but inside its backoff: not read, not an error, counted as held back.
      expect(historyCallsFor(fixture.reader, "session:b")).toEqual([0, 2]);
      expect(latestRun(fixture.db)).toEqual(expect.objectContaining({ status: "done", error_count: 0 }));
      expect(latestHeldBack(fixture.db)).toBe(1);

      expireBackoff(fixture.db);
      await fixture.server.runDeltaReindex();

      // Resumed from the last page it fully indexed, not from the start.
      expect(historyCallsFor(fixture.reader, "session:b")).toEqual([0, 2, 2, 4]);
      expect(messageCount(fixture.db, "session:b")).toBe(6);
      expect(sessionCursor(fixture.db, "session:b")).toEqual(
        expect.objectContaining({ lastSeq: 6, complete: true }),
      );
      expect(failureRows(fixture.db)).toEqual([]);
      expect(latestRun(fixture.db).error_count).toBe(0);
    } finally {
      fixture.close();
    }
  });

  it("reads a session that keeps changing and keeps failing once per backoff window, not on every change", async () => {
    // The mai session was active: it changed every hour and failed every hour.
    const fixture = createStallFixture();
    try {
      await fixture.server.runFullReindex();
      const first = failureRows(fixture.db)[0]!;
      const readsAfterFailure = historyCallsFor(fixture.reader, "session:b").length;

      for (let turn = 6; turn <= 8; turn += 1) {
        fixture.reader.append("session:b", historyItem(turn, `session:b-${turn}`, "user", `session:b message ${turn}`));
        await fixture.server.runDeltaReindex();
        expect(historyCallsFor(fixture.reader, "session:b")).toHaveLength(readsAfterFailure);
        expect(latestRun(fixture.db)).toEqual(expect.objectContaining({ status: "done", error_count: 0 }));
        expect(latestHeldBack(fixture.db)).toBe(1);
      }
      // The live trigger, which fires on every turn, holds it back too.
      fixture.reader.append("session:b", historyItem(9, "session:b-9", "user", "session:b message 9"));
      const live = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "session",
        sessionKey: "session:b",
      });
      expect(live.body).toEqual(expect.objectContaining({ ok: true, outcome: "held_back" }));
      expect(historyCallsFor(fixture.reader, "session:b")).toHaveLength(readsAfterFailure);
      expect(failureRows(fixture.db)).toEqual([expect.objectContaining({ attempts: 1, item_rev: "rev-1" })]);

      // Once the backoff runs out it is read again; failing again doubles the wait.
      expireBackoff(fixture.db);
      await fixture.server.runDeltaReindex();

      expect(historyCallsFor(fixture.reader, "session:b").length).toBeGreaterThan(readsAfterFailure);
      const second = failureRows(fixture.db)[0]!;
      expect(second).toEqual(expect.objectContaining({ attempts: 2, item_rev: "rev-5" }));
      expect(second.first_failed_at).toBe(first.first_failed_at);
      expect(backoffMs(second)).toBe(2 * HOUR_MS);
      expect(latestRun(fixture.db)).toEqual(expect.objectContaining({ status: "done", error_count: 1 }));
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("retries an unchanged failed session once its backoff has passed", async () => {
    const fixture = createStallFixture();
    try {
      await fixture.server.runFullReindex();
      const callsAfterFailure = historyCallsFor(fixture.reader, "session:b").length;

      expireBackoff(fixture.db);
      await fixture.server.runDeltaReindex();

      expect(historyCallsFor(fixture.reader, "session:b").length).toBeGreaterThan(callsAfterFailure);
      expect(failureRows(fixture.db)).toEqual([
        expect.objectContaining({ attempts: 2, item_rev: "rev-1" }),
      ]);
      expect(backoffMs(failureRows(fixture.db)[0]!)).toBe(2 * HOUR_MS);

      fixture.reader.hiddenSeqs.delete("session:b");
      expireBackoff(fixture.db);
      await fixture.server.runDeltaReindex();

      expect(messageCount(fixture.db, "session:b")).toBe(5);
      expect(failureRows(fixture.db)).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("caps the backoff at a day", async () => {
    const fixture = createStallFixture();
    try {
      await fixture.server.runFullReindex();
      for (let attempt = 2; attempt <= 7; attempt += 1) {
        expireBackoff(fixture.db);
        await fixture.server.runDeltaReindex();
      }

      const mark = failureRows(fixture.db)[0]!;
      expect(mark.attempts).toBe(7);
      expect(backoffMs(mark)).toBe(24 * HOUR_MS);
    } finally {
      fixture.close();
    }
  });

  it("a forced full reindex clears every mark and retries the session", async () => {
    const fixture = createStallFixture();
    try {
      await fixture.server.runFullReindex();
      // Fixed without the session changing: only the forced sweep retries it now.
      fixture.reader.hiddenSeqs.delete("session:b");

      await fixture.server.runFullReindex();

      expect(messageCount(fixture.db, "session:b")).toBe(5);
      expect(failureRows(fixture.db)).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("a forced sessions sweep clears the marks too", async () => {
    const fixture = createStallFixture();
    try {
      await fixture.server.runFullReindex();
      fixture.reader.hiddenSeqs.delete("session:b");

      const response = await postJson(fixture.server, "/ingest/reindex-scope", { scope: "sessions" });

      expect(response.status).toBe(200);
      expect(messageCount(fixture.db, "session:b")).toBe(5);
      expect(failureRows(fixture.db)).toEqual([]);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("a gateway outage marks no session failed and ends the run with a run-level error", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "first")]);
    fixture.reader.addSession("session:b", [historyItem(1, "b-1", "user", "second")]);
    try {
      await fixture.server.runFullReindex();
      fixture.reader.append("session:a", historyItem(2, "a-2", "user", "first again"));
      fixture.reader.append("session:b", historyItem(2, "b-2", "user", "second again"));
      fixture.reader.downAfterCatalog = true;

      await expect(fixture.server.runDeltaReindex()).rejects.toThrow("ECONNREFUSED");

      const run = latestRun(fixture.db);
      expect(run.status).toBe("failed");
      expect(run.error_text).toContain("ECONNREFUSED");
      expect(failureRows(fixture.db)).toEqual([]);

      fixture.reader.downAfterCatalog = false;
      const recovered = await fixture.server.runDeltaReindex();

      expect(recovered.ok).toBe(true);
      expect(messageCount(fixture.db, "session:a")).toBe(2);
      expect(messageCount(fixture.db, "session:b")).toBe(2);
      expect(latestRun(fixture.db)).toEqual(expect.objectContaining({ status: "done", error_count: 0 }));
    } finally {
      fixture.close();
    }
  });

  it("a rejected gateway credential ends the run without marking the session", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "first")]);
    fixture.reader.historyErrors.set(
      "session:a",
      () => new GatewayReaderHttpError(401, "/sessions/session%3Aa/history"),
    );
    try {
      await expect(fixture.server.runFullReindex()).rejects.toThrow("gateway_reader_http_401");

      expect(latestRun(fixture.db).status).toBe("failed");
      expect(failureRows(fixture.db)).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("marks only the session that timed out while the gateway still answers", async () => {
    const fixture = createStallFixture();
    fixture.reader.hiddenSeqs.delete("session:b");
    fixture.reader.historyErrors.set(
      "session:b",
      () => new Error("gateway_reader_timeout:/sessions/session%3Ab/history"),
    );
    try {
      const result = await fixture.server.runFullReindex();

      expect(result.ok).toBe(true);
      expect(fixture.reader.exactCalls).toContain("session:b");
      expect(failureRows(fixture.db)).toEqual([
        expect.objectContaining({ scope_key: "session:session:b", error_code: "gateway_reader_timeout" }),
      ]);
      expect(messageCount(fixture.db, "session:c")).toBe(5);
    } finally {
      fixture.close();
    }
  });

  it("marks a session whose history is gone once, without the missing-scope sweep re-reading it", async () => {
    // The exact catalogue lookup still lists the session, so the old missing-scope
    // sweep read it again and the second 404 failed the run.
    const fixture = createFixture();
    for (const key of ["session:a", "session:b", "session:c"]) {
      fixture.reader.addSession(key, [historyItem(1, `${key}-1`, "user", key)]);
    }
    try {
      await fixture.server.runFullReindex();
      fixture.reader.append("session:b", historyItem(2, "session:b-2", "user", "more"));
      fixture.reader.historyGoneFor = "session:b";
      const callsBefore = historyCallsFor(fixture.reader, "session:b").length;
      fixture.reader.exactCalls.length = 0;

      const result = await fixture.server.runDeltaReindex();

      expect(result.ok).toBe(true);
      // Stamped seen when it failed, so the missing-scope sweep did not look it up again.
      expect(fixture.reader.exactCalls).not.toContain("session:b");
      const run = latestRun(fixture.db);
      expect(run.status).toBe("done");
      expect(run.error_count).toBe(1);
      expect(run.error_text).toContain("session_history_gone:session:b");
      expect(historyCallsFor(fixture.reader, "session:b")).toHaveLength(callsBefore + 1);
      // Its documents stay until the catalogue stops listing it.
      expect(messageCount(fixture.db, "session:b")).toBe(1);
      expect(failureRows(fixture.db)).toEqual([
        expect.objectContaining({ scope_key: "session:session:b", error_code: "session_history_gone" }),
      ]);

      await fixture.server.runDeltaReindex();
      expect(historyCallsFor(fixture.reader, "session:b")).toHaveLength(callsBefore + 1);
    } finally {
      fixture.close();
    }
  });

  it("the missing-scope sweep marks what it cannot read and still finishes", async () => {
    // That sweep loops until every scope it lists is stamped seen or deleted,
    // and it had no error handling at all: one failure there failed the run.
    const fixture = createFixture({ catalogPageSize: 1 });
    for (const key of ["session:a", "session:moved", "session:odd"]) {
      fixture.reader.addSession(key, [historyItem(1, `${key}-1`, "user", key)]);
    }
    try {
      await fixture.server.runFullReindex();
      // Both drop out of the page walk, so only the exact lookups reach them.
      fixture.reader.catalogKeys = ["session:a"];
      fixture.reader.append("session:moved", historyItem(2, "session:moved-2", "user", "more"));
      fixture.reader.historyErrors.set(
        "session:moved",
        () => new GatewayReaderHttpError(500, "/sessions/session%3Amoved/history"),
      );
      fixture.reader.malformedCatalogKeys.add("session:odd");

      const result = await fixture.server.runDeltaReindex();

      expect(result.ok).toBe(true);
      const run = latestRun(fixture.db);
      expect(run.status).toBe("done");
      expect(run.error_text).toContain("gateway_reader_http_500:session:moved");
      expect(run.error_text).toContain("catalog_rev_invalid:session:odd");
      expect(failureRows(fixture.db)).toEqual([
        expect.objectContaining({ scope_key: "session:session:moved", error_code: "gateway_reader_http_500" }),
        expect.objectContaining({ scope_key: "session:session:odd", error_code: "catalog_rev_invalid" }),
      ]);
      // Neither is mistaken for a deleted session.
      expect(messageCount(fixture.db, "session:moved")).toBe(1);
      expect(messageCount(fixture.db, "session:odd")).toBe(1);
    } finally {
      fixture.close();
    }
  });

  it("the live session trigger honours the mark until its backoff runs out, even when the session changes", async () => {
    const fixture = createStallFixture();
    try {
      await fixture.server.runFullReindex();
      const callsAfterFailure = historyCallsFor(fixture.reader, "session:b").length;

      const unchanged = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "session",
        sessionKey: "session:b",
      });
      expect(unchanged.status).toBe(200);
      expect(unchanged.body).toEqual(expect.objectContaining({ ok: true, outcome: "held_back" }));
      expect(historyCallsFor(fixture.reader, "session:b")).toHaveLength(callsAfterFailure);

      fixture.reader.hiddenSeqs.delete("session:b");
      fixture.reader.append("session:b", historyItem(6, "session:b-6", "user", "session:b message 6"));
      const changed = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "session",
        sessionKey: "session:b",
      });
      expect(changed.body).toEqual(expect.objectContaining({ ok: true, outcome: "held_back" }));
      expect(historyCallsFor(fixture.reader, "session:b")).toHaveLength(callsAfterFailure);

      expireBackoff(fixture.db);
      const retried = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "session",
        sessionKey: "session:b",
      });
      expect(retried.status).toBe(200);
      expect(retried.body).toEqual(expect.objectContaining({ ok: true, outcome: "indexed" }));
      expect(messageCount(fixture.db, "session:b")).toBe(6);
      expect(failureRows(fixture.db)).toEqual([]);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("the live session trigger records a failure without failing its run", async () => {
    const fixture = createStallFixture();
    try {
      const response = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "session",
        sessionKey: "session:b",
      });

      expect(response.status).toBe(200);
      expect(response.body).toEqual(expect.objectContaining({ ok: true, outcome: "failed" }));
      expect(latestRun(fixture.db)).toEqual(expect.objectContaining({ status: "done", error_count: 1 }));
      expect(failureRows(fixture.db)).toEqual([
        expect.objectContaining({ scope_key: "session:session:b" }),
      ]);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("lists failed sessions on the admin status page without their content", async () => {
    const fixture = createStallFixture();
    fixture.reader.rename("session:b", "Quarterly harbour plans");
    try {
      await fixture.server.runFullReindex();

      const status = await getJson(fixture.server, "/admin/status");

      const failures = status.failures as {
        total: number;
        items: Array<Record<string, unknown>>;
      };
      expect(failures.total).toBe(1);
      expect(failures.items).toEqual([
        {
          kind: "session",
          key: "session:b",
          code: "gateway_history_cursor_did_not_advance",
          rev: "rev-1",
          attempts: 1,
          firstFailedAt: expect.any(String),
          lastFailedAt: expect.any(String),
          nextRetryAt: expect.any(String),
        },
      ]);
      const text = JSON.stringify(status);
      expect(text).not.toContain("Quarterly harbour plans");
      expect(text).not.toContain("session:b message");
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("restarts the catalogue walk when a resumed cursor no longer matches an agent", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    for (const key of ["session:a", "session:b", "session:c"]) {
      fixture.reader.addSession(key, [historyItem(1, `${key}-1`, "user", key)]);
    }
    fixture.reader.failCatalogCursorOnce = "1";
    try {
      await expect(fixture.server.runFullReindex()).rejects.toThrow("catalog_interrupted");
      // The agent the stored cursor names is deleted before the resume.
      fixture.reader.rejectCatalogCursorOnce = "1";

      const resumed = await fixture.server.runDeltaReindex();

      expect(resumed.ok).toBe(true);
      expect(fixture.reader.catalogCalls.slice(-4)).toEqual(["1", undefined, "1", "2"]);
      expect(countRows(fixture.db, "type = 'session'")).toBe(3);
      expect(readIndexVersion(fixture.db)).toBe(CURRENT_INDEX_VERSION);
    } finally {
      fixture.close();
    }
  });

  it("indexes the rest of a catalogue page past a malformed row and keeps that session's documents", async () => {
    const fixture = createFixture();
    for (const key of ["session:a", "session:b", "session:c"]) {
      fixture.reader.addSession(key, [historyItem(1, `${key}-1`, "user", key)]);
    }
    try {
      await fixture.server.runFullReindex();
      fixture.reader.append("session:c", historyItem(2, "session:c-2", "user", "later"));
      fixture.reader.malformedCatalogKeys.add("session:b");
      fixture.reader.exactCalls.length = 0;

      const result = await fixture.server.runDeltaReindex();

      expect(result.ok).toBe(true);
      const run = latestRun(fixture.db);
      expect(run.status).toBe("done");
      expect(run.error_count).toBe(1);
      expect(run.error_text).toContain("catalog_row_invalid:session:b:catalog_rev_invalid");
      // Stamped seen in the walk, so not looked up again as a missing session.
      expect(fixture.reader.exactCalls).not.toContain("session:b");
      expect(messageCount(fixture.db, "session:b")).toBe(1);
      expect(messageCount(fixture.db, "session:c")).toBe(2);
      // Named on the status page, not only in a summary that keeps five errors.
      expect(failureRows(fixture.db)).toEqual([
        expect.objectContaining({ scope_key: "session:session:b", error_code: "catalog_row_invalid" }),
      ]);

      fixture.reader.malformedCatalogKeys.delete("session:b");
      fixture.reader.append("session:b", historyItem(2, "session:b-2", "user", "fixed"));
      await fixture.server.runDeltaReindex();
      expect(messageCount(fixture.db, "session:b")).toBe(2);
      expect(failureRows(fixture.db)).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("a broken workspace, plugin DB or 1p.json fails only that source and keeps its documents", async () => {
    // A workspace whose tree cannot be crawled, a plugin DB without its tasks
    // table, and a missing 1p.json each aborted the whole run before a single
    // session was read.
    const fixture = createFixture();
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "first")]);
    const { pluginDbPath, wsA, wsB } = createBrokenSourcesPluginDb(fixture.root);
    const server = createServer({
      config: { ...fixture.config, pluginDbPath },
      db: fixture.db,
      gatewayReader: fixture.reader,
    });
    try {
      await server.runFullReindex();
      expect(countRows(fixture.db, "scope_key = 'workspace_files:wsA'")).toBe(2);
      expect(countRows(fixture.db, "scope_key = 'job_tasks:job-1'")).toBe(1);
      expect(countRows(fixture.db, "type = 'agent'")).toBe(1);
      expect(readMetaCursorValue(fixture.db, WORKSPACE_CONTENT_VERSION_CURSOR)).toBe(String(WORKSPACE_CONTENT_VERSION));

      // A workspace root that is now a file cannot be listed on any platform, as root or not.
      fs.rmSync(wsA, { recursive: true });
      fs.writeFileSync(wsA, "not a directory");
      const broken = openDatabase(pluginDbPath);
      broken.exec("DROP TABLE tasks");
      broken.close();
      fs.rmSync(fixture.config.playerOneConfigPath);
      fs.writeFileSync(path.join(wsB, "b2.md"), "b2");
      fixture.reader.append("session:a", historyItem(2, "a-2", "user", "again"));

      const result = await server.runDeltaReindex();

      expect(result.ok).toBe(true);
      const run = latestRun(fixture.db);
      expect(run.status).toBe("done");
      expect(run.error_count).toBe(4);
      expect(run.error_text).toContain("source_failed:jobs:");
      expect(run.error_text).toContain("ENOTDIR:workspace_files:wsA");
      expect(run.error_text).toContain("source_failed:agents:player_one_config_unreadable");
      expect(run.error_text).toContain("source_failed:skills:player_one_config_unreadable");
      // Everything the broken sources had indexed is kept, not orphan-swept.
      expect(countRows(fixture.db, "scope_key = 'workspace_files:wsA'")).toBe(2);
      expect(countRows(fixture.db, "scope_key = 'job_tasks:job-1'")).toBe(1);
      expect(countRows(fixture.db, "type = 'agent'")).toBe(1);
      // ...and everything else carried on.
      expect(countRows(fixture.db, "scope_key = 'workspace_files:wsB'")).toBe(2);
      expect(messageCount(fixture.db, "session:a")).toBe(2);

      // A forced reindex did not rewrite wsA's documents, so the content
      // marker stays unset and the boot-time content sweep runs again.
      fixture.db.prepare("DELETE FROM search_sync_cursors WHERE source = ?").run(WORKSPACE_CONTENT_VERSION_CURSOR);
      await server.runFullReindex();
      expect(readMetaCursorValue(fixture.db, WORKSPACE_CONTENT_VERSION_CURSOR)).toBeNull();
      expect(countRows(fixture.db, "scope_key = 'workspace_files:wsA'")).toBe(2);
    } finally {
      fixture.close();
    }
  });

  it("leaves the sessions room in the run summary, however many other sources fail first", async () => {
    // Every other source is read before the sessions, and a run keeps five error
    // samples, first come first kept. Two unreadable workspaces and the three
    // sources of a broken plugin DB and 1p.json took all five, so each session
    // that failed to index showed only as "+N more".
    const fixture = createFixture();
    const sessions = ["session:a", "session:b", "session:c", "session:d"];
    for (const key of sessions) fixture.reader.addSession(key, [historyItem(1, `${key}-1`, "user", "first")]);
    const { pluginDbPath, wsA, wsB } = createBrokenSourcesPluginDb(fixture.root);
    const server = createServer({
      config: { ...fixture.config, pluginDbPath },
      db: fixture.db,
      gatewayReader: fixture.reader,
    });
    try {
      await server.runFullReindex();
      for (const ws of [wsA, wsB]) {
        fs.rmSync(ws, { recursive: true });
        fs.writeFileSync(ws, "not a directory");
      }
      const broken = openDatabase(pluginDbPath);
      broken.exec("DROP TABLE tasks");
      broken.close();
      fs.rmSync(fixture.config.playerOneConfigPath);
      fixture.reader.append("session:a", historyItem(2, "session:a-2", "user", "again"));
      const failing = ["session:b", "session:c", "session:d"];
      for (const key of failing) {
        fixture.reader.append(key, historyItem(2, `${key}-2`, "user", "again"));
        failNextHistoryRead(fixture.reader, key, () =>
          new GatewayReaderHttpError(500, `/sessions/${encodeURIComponent(key)}/history`));
      }

      await expect(server.runDeltaReindex()).resolves.toMatchObject({ ok: true, errors: 8 });

      const run = latestRun(fixture.db);
      expect(run.status).toBe("done");
      // The first two sources' failures, then three places for the sessions'.
      expect(run.error_text).toContain("source_failed:jobs:");
      expect(run.error_text).toContain("ENOTDIR:workspace_files:wsA");
      expect(run.error_text).not.toContain("wsB");
      for (const key of failing) expect(run.error_text).toContain(`gateway_reader_http_500:${key}`);
      expect(run.error_text).toContain("+3 more");
      expect(messageCount(fixture.db, "session:a")).toBe(2);
    } finally {
      fixture.close();
    }
  });

  it("a plugin DB whose workspaces cannot be listed fails only the workspaces and keeps their documents", async () => {
    // The workspace source opens the plugin DB and lists the workspaces on its
    // first step, not when it is created, so this is a failure to read the
    // source rather than to open it.
    const fixture = createFixture();
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "first")]);
    const { pluginDbPath } = createBrokenSourcesPluginDb(fixture.root);
    const server = createServer({
      config: { ...fixture.config, pluginDbPath },
      db: fixture.db,
      gatewayReader: fixture.reader,
    });
    try {
      await server.runFullReindex();
      expect(countRows(fixture.db, "scope_key = 'workspace_files:wsA'")).toBe(2);
      const broken = openDatabase(pluginDbPath);
      broken.exec("DROP TABLE workspaces");
      broken.close();
      fixture.reader.append("session:a", historyItem(2, "a-2", "user", "again"));

      await expect(server.runDeltaReindex()).resolves.toMatchObject({ ok: true });

      const run = latestRun(fixture.db);
      expect(run.status).toBe("done");
      expect(run.error_count).toBe(1);
      expect(run.error_text).toContain("source_failed:workspaces:");
      expect(countRows(fixture.db, "scope_key = 'workspace_files:wsA'")).toBe(2);
      expect(countRows(fixture.db, "scope_key = 'workspace_files:wsB'")).toBe(1);
      expect(countRows(fixture.db, "scope_key = 'job_tasks:job-1'")).toBe(1);
      expect(messageCount(fixture.db, "session:a")).toBe(2);
    } finally {
      fixture.close();
    }
  });

  // chmod cannot hide a directory from root, and does not on Windows.
  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "a workspace with one unreadable directory fails only that workspace",
    async () => {
      const fixture = createFixture();
      const { pluginDbPath, wsA } = createBrokenSourcesPluginDb(fixture.root);
      const server = createServer({
        config: { ...fixture.config, pluginDbPath },
        db: fixture.db,
        gatewayReader: fixture.reader,
      });
      try {
        await server.runFullReindex();
        expect(countRows(fixture.db, "scope_key = 'workspace_files:wsA'")).toBe(2);

        fs.chmodSync(path.join(wsA, "locked"), 0o000);
        const result = await server.runDeltaReindex();

        expect(result.ok).toBe(true);
        const run = latestRun(fixture.db);
        expect(run.status).toBe("done");
        expect(run.error_count).toBe(1);
        expect(run.error_text).toContain("EACCES:workspace_files:wsA");
        expect(countRows(fixture.db, "scope_key = 'workspace_files:wsA'")).toBe(2);
        expect(countRows(fixture.db, "scope_key = 'workspace_files:wsB'")).toBe(1);
      } finally {
        fs.chmodSync(path.join(wsA, "locked"), 0o755);
        fixture.close();
      }
    },
  );

  it("closes an agents scope run that fails instead of leaving it running", async () => {
    const fixture = createFixture();
    try {
      // A missing 1p.json is the source's failure: named, nothing deleted, the run done.
      fs.rmSync(fixture.config.playerOneConfigPath);
      const unreadable = await postJson(fixture.server, "/ingest/reindex-scope", { scope: "agents" });
      expect(unreadable.status).toBe(200);
      expect(latestRun(fixture.db)).toMatchObject({ status: "done", error_count: 1 });
      expect(latestRun(fixture.db).error_text).toContain("source_failed:agents:player_one_config_unreadable");

      // A failure of the index database itself ends the run, and closes its row.
      fs.writeFileSync(fixture.config.playerOneConfigPath, "{}");
      fixture.db.exec(`
        CREATE TRIGGER fail_agent_documents BEFORE INSERT ON search_documents
        WHEN NEW.scope_key LIKE 'agent:%'
        BEGIN SELECT json('not json'); END
      `);
      const response = await postJson(fixture.server, "/ingest/reindex-scope", { scope: "agents" });

      expect(response.status).toBe(500);
      expect(latestRun(fixture.db).status).toBe("failed");
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });
});

describe("failure marks: forced reads, outages and housekeeping", () => {
  it.each([
    ["a forced full reindex", "full"],
    ["a forced sessions sweep", "sessions"],
  ] as const)(
    "%s that fails a session before its first page lands re-reads it from seq 0 on the retry",
    async (_label, how) => {
      // The backfill after the locator skew: sessions stored complete with no
      // message documents, read again by a forced sweep. One transient error on
      // a session's first page must not leave it complete, empty and unmarked.
      const fixture = createFixture({ catalogPageSize: 1, historyPageSize: 2 });
      for (const key of ["session:a", "session:b", "session:c"]) fixture.reader.addSession(key, fiveMessages(key));
      try {
        await fixture.server.runFullReindex();
        fixture.db.prepare(
          "DELETE FROM search_documents WHERE type = 'session_message' AND session_key = 'session:b'",
        ).run();
        failNextHistoryRead(fixture.reader, "session:b", () =>
          new GatewayReaderHttpError(500, "/sessions/session%3Ab/history"));

        if (how === "full") {
          await fixture.server.runFullReindex();
        } else {
          const response = await postJson(fixture.server, "/ingest/reindex-scope", { scope: "sessions" });
          expect(response.status).toBe(200);
        }

        expect(failureRows(fixture.db)).toEqual([
          expect.objectContaining({ scope_key: "session:session:b", error_code: "gateway_reader_http_500" }),
        ]);
        expect(sessionCursor(fixture.db, "session:b")).toEqual(
          expect.objectContaining({ lastSeq: 0, complete: false }),
        );

        expireBackoff(fixture.db);
        const readsBefore = historyCallsFor(fixture.reader, "session:b").length;
        await fixture.server.runDeltaReindex();

        expect(historyCallsFor(fixture.reader, "session:b").slice(readsBefore)).toEqual([0, 2, 4]);
        expect(messageCount(fixture.db, "session:b")).toBe(5);
        expect(failureRows(fixture.db)).toEqual([]);
        expect(sessionCursor(fixture.db, "session:b")).toEqual(
          expect.objectContaining({ lastSeq: 5, complete: true }),
        );
      } finally {
        await closeServer(fixture.server);
        fixture.close();
      }
    },
  );

  it("a forced sweep holds back a session the live trigger marked while it ran, and the retry reads it from seq 0", async () => {
    const fixture = createFixture({ catalogPageSize: 1, historyPageSize: 10 });
    for (const key of ["session:a", "session:b", "session:c"]) fixture.reader.addSession(key, fiveMessages(key));
    try {
      await fixture.server.runFullReindex();
      fixture.db.prepare(
        "DELETE FROM search_documents WHERE type = 'session_message' AND session_key = 'session:b'",
      ).run();
      fixture.reader.append("session:b", historyItem(6, "session:b-6", "user", "six"));
      const pause = fixture.reader.pauseCatalogCursorOnce("1");
      const sweep = fixture.server.runFullReindex();
      await pause.entered;
      failNextHistoryRead(fixture.reader, "session:b", () =>
        new GatewayReaderHttpError(500, "/sessions/session%3Ab/history"));
      const live = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "session",
        sessionKey: "session:b",
      });
      expect(live.body).toEqual(expect.objectContaining({ ok: true, outcome: "failed" }));
      const readsBefore = historyCallsFor(fixture.reader, "session:b").length;

      pause.release();
      await sweep;

      // A failure since the operator asked: the sweep does not read it again,
      // but it owes the session a read from the start.
      expect(historyCallsFor(fixture.reader, "session:b")).toHaveLength(readsBefore);
      expect(sessionCursor(fixture.db, "session:b")).toEqual(
        expect.objectContaining({ lastSeq: 0, complete: false }),
      );

      expireBackoff(fixture.db);
      await fixture.server.runDeltaReindex();

      expect(historyCallsFor(fixture.reader, "session:b").slice(readsBefore)).toEqual([0]);
      expect(messageCount(fixture.db, "session:b")).toBe(6);
      expect(failureRows(fixture.db)).toEqual([]);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("forgets the mark of a never-indexed session that failed in the live trigger and then left the catalogue", async () => {
    const fixture = createFixture({ catalogPageSize: 1, historyPageSize: 2 });
    fixture.reader.addSession("session:a", fiveMessages("session:a"));
    try {
      await fixture.server.runFullReindex();
      fixture.reader.addSession("session:new", fiveMessages("session:new"));
      failNextHistoryRead(fixture.reader, "session:new", () =>
        new GatewayReaderHttpError(500, "/sessions/session%3Anew/history"));
      const live = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "session",
        sessionKey: "session:new",
      });
      expect(live.body).toEqual(expect.objectContaining({ outcome: "failed" }));
      expect(failureRows(fixture.db).map((row) => row.scope_key)).toEqual(["session:session:new"]);

      fixture.reader.remove("session:new");
      await fixture.server.runDeltaReindex();

      expect(failureRows(fixture.db)).toEqual([]);
      expect(fixture.db.prepare(
        "SELECT 1 FROM search_sync_cursors WHERE source = 'session:session:new'",
      ).get()).toBeUndefined();
      expect(latestRun(fixture.db)).toEqual(expect.objectContaining({ status: "done", error_count: 0 }));
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("marks a session the gateway goes down on twice in a row, then holds it back and indexes the rest", async () => {
    // A session whose read crashes the gateway, or blocks it past the probe,
    // looks exactly like a gateway restart. The first time it is forgiven; the
    // second time in a row it is the session's failure, or it would end every run.
    const fixture = createFixture({ catalogPageSize: 1 });
    for (const key of ["session:a", "session:b", "session:c"]) fixture.reader.addSession(key, fiveMessages(key));
    try {
      await fixture.server.runFullReindex();
      for (const key of ["session:b", "session:c"]) {
        fixture.reader.append(key, historyItem(6, `${key}-6`, "user", "six"));
      }
      fixture.reader.crashesGatewayFor.add("session:b");

      await expect(fixture.server.runDeltaReindex()).rejects.toThrow("ECONNREFUSED");
      expect(latestRun(fixture.db).status).toBe("failed");
      expect(failureRows(fixture.db)).toEqual([]);

      fixture.reader.restart();
      await expect(fixture.server.runDeltaReindex()).rejects.toThrow("ECONNREFUSED");
      expect(latestRun(fixture.db).status).toBe("failed");
      expect(failureRows(fixture.db)).toEqual([
        expect.objectContaining({ scope_key: "session:session:b", error_code: "ECONNREFUSED", attempts: 1 }),
      ]);

      fixture.reader.restart();
      const readsBefore = historyCallsFor(fixture.reader, "session:b").length;
      const result = await fixture.server.runDeltaReindex();

      expect(result.ok).toBe(true);
      expect(historyCallsFor(fixture.reader, "session:b")).toHaveLength(readsBefore);
      expect(messageCount(fixture.db, "session:c")).toBe(6);
      expect(latestRun(fixture.db)).toEqual(expect.objectContaining({ status: "done", error_count: 0 }));
      expect(latestHeldBack(fixture.db)).toBe(1);
    } finally {
      fixture.close();
    }
  });

  it("forgives a session the gateway went down on once, as soon as it reads cleanly", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    for (const key of ["session:a", "session:b"]) fixture.reader.addSession(key, fiveMessages(key));
    try {
      await fixture.server.runFullReindex();
      fixture.reader.append("session:b", historyItem(6, "session:b-6", "user", "six"));
      fixture.reader.crashesGatewayFor.add("session:b");
      await expect(fixture.server.runDeltaReindex()).rejects.toThrow("ECONNREFUSED");

      // A restart that happened to land on session:b: it reads cleanly next time.
      fixture.reader.crashesGatewayFor.delete("session:b");
      fixture.reader.restart();
      await fixture.server.runDeltaReindex();
      expect(messageCount(fixture.db, "session:b")).toBe(6);

      // Another restart on the same session later is a first time again.
      fixture.reader.append("session:b", historyItem(7, "session:b-7", "user", "seven"));
      fixture.reader.crashesGatewayFor.add("session:b");
      await expect(fixture.server.runDeltaReindex()).rejects.toThrow("ECONNREFUSED");
      expect(failureRows(fixture.db)).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("a run in which every session it reads fails is not reported as a run with no changes", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    const keys = ["session:a", "session:b", "session:c", "session:d"];
    for (const key of keys) fixture.reader.addSession(key, fiveMessages(key));
    try {
      await fixture.server.runFullReindex();
      for (const key of keys) {
        fixture.reader.append(key, historyItem(6, `${key}-6`, "user", "six"));
        fixture.reader.historyErrors.set(key, () => new GatewayReaderHttpError(500, "/sessions/x/history"));
      }

      const result = await fixture.server.runDeltaReindex();

      expect(result).toEqual(expect.objectContaining({ ok: true, skipped: false, errors: 4 }));
      expect(latestRun(fixture.db)).toEqual(expect.objectContaining({ status: "done", error_count: 4 }));
      expect(failureRows(fixture.db)).toHaveLength(4);
    } finally {
      fixture.close();
    }
  });

  it("names a session catalogue it cannot read on the status page until a walk completes", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    for (const key of ["session:a", "session:b"]) fixture.reader.addSession(key, fiveMessages(key));
    fixture.reader.failCatalogCursorOnce = "1";
    try {
      await expect(fixture.server.runFullReindex()).rejects.toThrow("catalog_interrupted");

      const status = await getJson(fixture.server, "/admin/status");
      const failures = status.failures as { total: number; items: Array<Record<string, unknown>> };
      expect(failures.total).toBe(1);
      expect(failures.items).toEqual([
        expect.objectContaining({ kind: "catalog", key: "sessions", code: "catalog_interrupted", attempts: 1 }),
      ]);

      await fixture.server.runDeltaReindex();
      expect(failureRows(fixture.db)).toEqual([]);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("deletes an excluded session's documents even while it is held back", async () => {
    const fixture = createStallFixture();
    try {
      await fixture.server.runFullReindex();
      expect(messageCount(fixture.db, "session:b")).toBe(2);
      // Trashed with nothing else about its row changing.
      fixture.reader.sessions.get("session:b")!.catalog.excluded = true;

      await fixture.server.runDeltaReindex();

      expect(countRows(fixture.db, "session_key = 'session:b'")).toBe(0);
      expect(failureRows(fixture.db)).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("trashing a marked session through /ingest/replace forgets its mark", async () => {
    const fixture = createStallFixture();
    try {
      await fixture.server.runFullReindex();
      expect(failureRows(fixture.db)).toHaveLength(1);

      const trashed = await postJson(fixture.server, "/ingest/replace", {
        scopeKey: "session:session:b",
        documents: [],
      });

      expect(trashed.status).toBe(200);
      expect(failureRows(fixture.db)).toEqual([]);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("a marked session that leaves the catalogue loses its mark, in a sweep and in a point sync", async () => {
    const fixture = createStallFixture();
    try {
      await fixture.server.runFullReindex();
      fixture.reader.remove("session:b");
      await fixture.server.runDeltaReindex();
      expect(failureRows(fixture.db)).toEqual([]);
      expect(countRows(fixture.db, "session_key = 'session:b'")).toBe(0);

      fixture.reader.addSession("session:b", fiveMessages("session:b"));
      fixture.reader.hiddenSeqs.set("session:b", new Set([3, 4]));
      await postJson(fixture.server, "/ingest/reindex-scope", { scope: "session", sessionKey: "session:b" });
      expect(failureRows(fixture.db)).toHaveLength(1);
      fixture.reader.remove("session:b");
      const gone = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "session",
        sessionKey: "session:b",
      });

      expect(gone.body).toEqual(expect.objectContaining({ ok: true, outcome: "gone" }));
      expect(failureRows(fixture.db)).toEqual([]);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("names a catalogue whose cursor does not advance on the status page, and ends the run", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    for (const key of ["session:a", "session:b", "session:c"]) fixture.reader.addSession(key, fiveMessages(key));
    fixture.reader.stuckCatalogCursor = "1";
    try {
      await expect(fixture.server.runDeltaReindex()).rejects.toThrow("gateway_catalog_cursor_did_not_advance");

      const status = await getJson(fixture.server, "/admin/status");
      const failures = status.failures as { total: number; items: Array<Record<string, unknown>> };
      expect(failures.items).toEqual([
        expect.objectContaining({
          kind: "catalog",
          key: "sessions",
          code: "gateway_catalog_cursor_did_not_advance",
          attempts: 1,
        }),
      ]);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("names a malformed catalogue row once when the walk restarts past it", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    for (const key of ["session:a", "session:b", "session:c"]) fixture.reader.addSession(key, fiveMessages(key));
    try {
      await fixture.server.runFullReindex();
      fixture.reader.malformedCatalogKeys.add("session:b");
      fixture.reader.rejectCatalogCursorOnce = "2";
      fixture.reader.catalogCalls.length = 0;

      const result = await fixture.server.runDeltaReindex();

      // b's page is walked twice: before the cursor after it is rejected, and again after the restart.
      expect(fixture.reader.catalogCalls).toEqual([undefined, "1", "2", undefined, "1", "2"]);
      expect(result).toEqual(expect.objectContaining({ ok: true, errors: 2 }));
      const text = latestRun(fixture.db).error_text ?? "";
      expect(text.split("catalog_row_invalid:session:b")).toHaveLength(2);
    } finally {
      fixture.close();
    }
  });

  it("a catalogue cursor the gateway keeps rejecting ends the run instead of walking forever", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    for (const key of ["session:a", "session:b", "session:c"]) {
      fixture.reader.addSession(key, [historyItem(1, `${key}-1`, "user", key)]);
    }
    fixture.reader.failCatalogCursorOnce = "1";
    try {
      await expect(fixture.server.runFullReindex()).rejects.toThrow("catalog_interrupted");
      fixture.reader.rejectCatalogCursorAlways = "1";
      fixture.reader.catalogCalls.length = 0;

      await expect(fixture.server.runDeltaReindex()).rejects.toThrow("gateway_reader_http_400");

      // The resumed cursor, one walk from the start, and the cursor again: then it stops.
      expect(fixture.reader.catalogCalls).toEqual(["1", undefined, "1"]);
      expect(latestRun(fixture.db).status).toBe("failed");
    } finally {
      fixture.close();
    }
  });

  it("a failure of the index database itself still ends the run", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "first")]);
    const { pluginDbPath } = createBrokenSourcesPluginDb(fixture.root);
    // Any write of a job document fails inside SQLite with a plain SQLITE_ERROR,
    // as a full disk or a corrupt page would: not something one item caused.
    fixture.db.exec(`
      CREATE TRIGGER fail_job_documents BEFORE INSERT ON search_documents
      WHEN NEW.scope_key LIKE 'job%'
      BEGIN SELECT json('not json'); END
    `);
    const server = createServer({
      config: { ...fixture.config, pluginDbPath },
      db: fixture.db,
      gatewayReader: fixture.reader,
    });
    try {
      await expect(server.runFullReindex()).rejects.toThrow("malformed JSON");

      expect(latestRun(fixture.db).status).toBe("failed");
      expect(fixture.reader.historyCalls).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  it("the live trigger writes no run row for a session it holds back", async () => {
    // It fires after every turn of an active chat; a row per held-back ask
    // would push the hourly runs out of the run history.
    const fixture = createStallFixture();
    try {
      await fixture.server.runFullReindex();
      const runsBefore = runRowCount(fixture.db);

      for (let turn = 6; turn <= 8; turn += 1) {
        fixture.reader.append("session:b", historyItem(turn, `session:b-${turn}`, "user", `turn ${turn}`));
        const live = await postJson(fixture.server, "/ingest/reindex-scope", {
          scope: "session",
          sessionKey: "session:b",
        });
        expect(live.body).toEqual(expect.objectContaining({ ok: true, outcome: "held_back" }));
      }

      expect(runRowCount(fixture.db)).toBe(runsBefore);
      // A session that is read still gets its row.
      fixture.reader.append("session:a", historyItem(6, "session:a-6", "user", "six"));
      await postJson(fixture.server, "/ingest/reindex-scope", { scope: "session", sessionKey: "session:a" });
      expect(runRowCount(fixture.db)).toBe(runsBefore + 1);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it.each([
    ["a forced full reindex", "full"],
    ["the workspace content sweep", "workspaces"],
  ] as const)(
    "%s leaves the workspace content marker unset when one workspace's documents cannot be written",
    async (_label, how) => {
      const fixture = createFixture();
      const { pluginDbPath } = createBrokenSourcesPluginDb(fixture.root);
      const server = createServer({
        config: { ...fixture.config, pluginDbPath },
        db: fixture.db,
        gatewayReader: fixture.reader,
      });
      try {
        await server.runFullReindex();
        expect(readMetaCursorValue(fixture.db, WORKSPACE_CONTENT_VERSION_CURSOR)).toBe(String(WORKSPACE_CONTENT_VERSION));
        fixture.db.prepare("DELETE FROM search_sync_cursors WHERE source = ?").run(WORKSPACE_CONTENT_VERSION_CURSOR);
        // A constraint on wsA's rows: that scope's own failure, not the database's.
        fixture.db.exec(`
          CREATE TRIGGER refuse_wsA BEFORE INSERT ON search_documents
          WHEN NEW.scope_key = 'workspace_files:wsA'
          BEGIN SELECT RAISE(ABORT, 'refused'); END
        `);
        fixture.db.exec(`
          CREATE TRIGGER refuse_wsA_update BEFORE UPDATE ON search_documents
          WHEN NEW.scope_key = 'workspace_files:wsA'
          BEGIN SELECT RAISE(ABORT, 'refused'); END
        `);

        const result = how === "full" ? await server.runFullReindex() : await server.runWorkspacesReindex();

        expect(result.ok).toBe(true);
        const run = latestRun(fixture.db);
        expect(run.status).toBe("done");
        expect(run.error_text).toContain("SQLITE_CONSTRAINT_TRIGGER:workspace_files:wsA");
        expect(countRows(fixture.db, "scope_key = 'workspace_files:wsA'")).toBe(2);
        expect(readMetaCursorValue(fixture.db, WORKSPACE_CONTENT_VERSION_CURSOR)).toBeNull();
      } finally {
        fixture.close();
      }
    },
  );

  it("the live trigger: a catalogue row the gateway cannot serve fails the session, no answer fails the run", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "first")]);
    try {
      fixture.reader.malformedCatalogKeys.add("session:a");
      const bad = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "session",
        sessionKey: "session:a",
      });
      expect(bad.status).toBe(200);
      expect(bad.body).toEqual(expect.objectContaining({ ok: true, outcome: "failed" }));
      expect(latestRun(fixture.db)).toEqual(expect.objectContaining({ status: "done", error_count: 1 }));
      expect(latestRun(fixture.db).error_text).toContain("catalog_rev_invalid:session:a");
      const marked = failureRows(fixture.db);
      expect(marked).toEqual([
        expect.objectContaining({ scope_key: "session:session:a", error_code: "catalog_rev_invalid", attempts: 0 }),
      ]);
      // Its history was never asked for, so nothing is held back.
      expect(backoffMs(marked[0]!)).toBe(0);

      fixture.reader.malformedCatalogKeys.delete("session:a");
      fixture.reader.gatewayDown = true;
      const down = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "session",
        sessionKey: "session:a",
      });
      expect(down.status).toBe(500);
      expect(latestRun(fixture.db).status).toBe("failed");
      expect(failureRows(fixture.db)).toEqual(marked);

      // Once its row reads again it is indexed at once, and the mark goes.
      fixture.reader.restart();
      const fixed = await postJson(fixture.server, "/ingest/reindex-scope", {
        scope: "session",
        sessionKey: "session:a",
      });
      expect(fixed.body).toEqual(expect.objectContaining({ ok: true, outcome: "indexed" }));
      expect(messageCount(fixture.db, "session:a")).toBe(1);
      expect(failureRows(fixture.db)).toEqual([]);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });
  it.each([
    ["a malformed catalogue row", "row"],
    ["an exact lookup the gateway answers with an error", "lookup"],
  ] as const)(
    "a forced sweep that meets %s still owes that session a read from seq 0",
    async (_label, how) => {
      // A skew victim (stored complete, no message documents) whose row cannot
      // be read during the backfill must not later pass as complete and unchanged.
      const fixture = createFixture({ catalogPageSize: 1, historyPageSize: 10 });
      for (const key of ["session:a", "session:b", "session:c"]) fixture.reader.addSession(key, fiveMessages(key));
      try {
        await fixture.server.runFullReindex();
        fixture.db.prepare(
          "DELETE FROM search_documents WHERE type = 'session_message' AND session_key = 'session:b'",
        ).run();
        fixture.reader.malformedCatalogKeys.add("session:b");
        // Left out of the walk, it is reached only by the missing-scope sweep's exact lookup.
        if (how === "lookup") fixture.reader.catalogKeys = ["session:a", "session:c"];

        const sweep = await postJson(fixture.server, "/ingest/reindex-scope", { scope: "sessions" });

        expect(sweep.status).toBe(200);
        expect(latestRun(fixture.db)).toEqual(expect.objectContaining({ status: "done", error_count: 1 }));
        expect(sessionCursor(fixture.db, "session:b")).toEqual(
          expect.objectContaining({ lastSeq: 0, complete: false }),
        );

        fixture.reader.malformedCatalogKeys.delete("session:b");
        fixture.reader.catalogKeys = undefined;
        const readsBefore = historyCallsFor(fixture.reader, "session:b").length;
        await fixture.server.runDeltaReindex();

        expect(historyCallsFor(fixture.reader, "session:b").slice(readsBefore)).toEqual([0]);
        expect(messageCount(fixture.db, "session:b")).toBe(5);
        expect(failureRows(fixture.db)).toEqual([]);
        expect(sessionCursor(fixture.db, "session:b")).toEqual(
          expect.objectContaining({ lastSeq: 5, complete: true }),
        );
      } finally {
        await closeServer(fixture.server);
        fixture.close();
      }
    },
  );

  it("a live sync that overlaps a forced read of the same session leaves the session to the forced read", async () => {
    // On mai: the busy main chat's live trigger running while the backfill reaches it.
    const fixture = createFixture({ catalogPageSize: 1, historyPageSize: 10 });
    for (const key of ["session:a", "session:b", "session:c"]) fixture.reader.addSession(key, fiveMessages(key));
    try {
      await fixture.server.runFullReindex();
      fixture.db.prepare(
        "DELETE FROM search_documents WHERE type = 'session_message' AND session_key = 'session:b'",
      ).run();
      fixture.reader.append("session:b", historyItem(6, "session:b-6", "user", "six"));
      // The live trigger reads from the old complete cursor, and waits there.
      const pause = fixture.reader.pauseHistoryOnce("session:b", 5);
      const live = postJson(fixture.server, "/ingest/reindex-scope", { scope: "session", sessionKey: "session:b" });
      await pause.entered;
      failNextHistoryRead(fixture.reader, "session:b", () =>
        new GatewayReaderHttpError(500, "/sessions/session%3Ab/history"));

      const sweep = await postJson(fixture.server, "/ingest/reindex-scope", { scope: "sessions" });
      expect(sweep.status).toBe(200);
      const marks = failureRows(fixture.db);
      expect(marks).toEqual([
        expect.objectContaining({ scope_key: "session:session:b", error_code: "gateway_reader_http_500" }),
      ]);

      pause.release();
      expect((await live).body).toEqual(expect.objectContaining({ ok: true, outcome: "superseded" }));

      // The forced read's restart and its mark both stand.
      expect(sessionCursor(fixture.db, "session:b")).toEqual(
        expect.objectContaining({ lastSeq: 0, complete: false }),
      );
      expect(failureRows(fixture.db)).toEqual(marks);

      expireBackoff(fixture.db);
      const readsBefore = historyCallsFor(fixture.reader, "session:b").length;
      await fixture.server.runDeltaReindex();

      expect(historyCallsFor(fixture.reader, "session:b").slice(readsBefore)).toEqual([0]);
      expect(messageCount(fixture.db, "session:b")).toBe(6);
      expect(failureRows(fixture.db)).toEqual([]);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("a sweep whose read of a session is superseded does not read it again as a missing session", async () => {
    // The live trigger restarts the session on a new lineage while the sweep is
    // reading it. The sweep leaves the session to that read, and stamps it seen,
    // or its own missing-scope pass would look it up and read it a second time.
    const fixture = createFixture({ catalogPageSize: 1, historyPageSize: 10 });
    for (const key of ["session:a", "session:b", "session:c"]) fixture.reader.addSession(key, fiveMessages(key));
    try {
      await fixture.server.runFullReindex();
      fixture.reader.append("session:b", historyItem(6, "session:b-6", "user", "six"));
      const pause = fixture.reader.pauseHistoryOnce("session:b", 5);
      const sweep = fixture.server.runDeltaReindex();
      await pause.entered;

      fixture.reader.rewrite("session:b", "lineage-2", [historyItem(1, "session:b-new", "user", "new")]);
      const live = await postJson(fixture.server, "/ingest/reindex-scope", { scope: "session", sessionKey: "session:b" });
      expect(live.status).toBe(200);
      fixture.reader.exactCalls.length = 0;

      pause.release();
      await expect(sweep).resolves.toMatchObject({ ok: true });

      expect(fixture.reader.exactCalls).not.toContain("session:b");
      expect(messageCount(fixture.db, "session:b")).toBe(1);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("a resumed sessions sweep holds back a session that takes the gateway down, even after an hourly run", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    for (const key of ["session:a", "session:b", "session:c"]) fixture.reader.addSession(key, fiveMessages(key));
    try {
      await fixture.server.runFullReindex();
      fixture.reader.crashesGatewayFor.add("session:b");

      // Forgiven once as a restart, then marked the second time in a row.
      expect((await postJson(fixture.server, "/ingest/reindex-scope", { scope: "sessions" })).status).toBe(500);
      fixture.reader.restart();
      expect((await postJson(fixture.server, "/ingest/reindex-scope", { scope: "sessions" })).status).toBe(500);
      fixture.reader.restart();
      expect(failureRows(fixture.db)).toEqual([
        expect.objectContaining({ scope_key: "session:session:b", error_code: "ECONNREFUSED", attempts: 1 }),
      ]);

      // An hourly run while the sweep is pending stamps b seen under its own id.
      const hourly = await fixture.server.runDeltaReindex();
      expect(hourly).toEqual(expect.objectContaining({ ok: true, heldBack: 1 }));

      const readsBefore = historyCallsFor(fixture.reader, "session:b").length;
      const resumed = await postJson(fixture.server, "/ingest/reindex-scope", { scope: "sessions" });

      expect(resumed.status).toBe(200);
      expect(fixture.reader.gatewayDown).toBe(false);
      expect(historyCallsFor(fixture.reader, "session:b")).toHaveLength(readsBefore);
      expect(failureRows(fixture.db)).toEqual([expect.objectContaining({ attempts: 1 })]);
      expect(messageCount(fixture.db, "session:c")).toBe(5);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("a forced full reindex the gateway goes down on twice resumes past that session, owing it a read from seq 0", async () => {
    // The second outage marks the session, and that mark is what lets the resumed
    // forced sweep get past it: the sweep has not visited it, so without the mark
    // holding it back even under a forced read, every resume would read it again,
    // take the gateway down and fail, for good.
    const fixture = createFixture({ catalogPageSize: 1 });
    for (const key of ["session:a", "session:b", "session:c"]) fixture.reader.addSession(key, fiveMessages(key));
    try {
      await fixture.server.runFullReindex();
      fixture.reader.crashesGatewayFor.add("session:b");
      fixture.reader.append("session:c", historyItem(6, "session:c-6", "user", "six"));

      await expect(fixture.server.runFullReindex()).rejects.toThrow("ECONNREFUSED");
      expect(failureRows(fixture.db)).toEqual([]);
      fixture.reader.restart();
      await expect(fixture.server.runFullReindex()).rejects.toThrow("ECONNREFUSED");
      expect(failureRows(fixture.db)).toEqual([
        expect.objectContaining({ scope_key: "session:session:b", error_code: "ECONNREFUSED", attempts: 1 }),
      ]);
      fixture.reader.restart();

      const readsBefore = historyCallsFor(fixture.reader, "session:b").length;
      const resumed = await fixture.server.runFullReindex();

      expect(resumed.ok).toBe(true);
      expect(fixture.reader.gatewayDown).toBe(false);
      expect(historyCallsFor(fixture.reader, "session:b")).toHaveLength(readsBefore);
      expect(messageCount(fixture.db, "session:c")).toBe(6);
      expect(failureRows(fixture.db)).toEqual([expect.objectContaining({ scope_key: "session:session:b", attempts: 1 })]);
      expect(latestHeldBack(fixture.db)).toBe(1);
      // The forced read it was owed is not lost: its documents stay, and its next read starts from seq 0.
      expect(messageCount(fixture.db, "session:b")).toBe(5);
      expect(sessionCursor(fixture.db, "session:b")).toEqual(
        expect.objectContaining({ lastSeq: 0, complete: false }),
      );
    } finally {
      fixture.close();
    }
  });

  it("says on the status page and in the run summary how many sessions a run held back", async () => {
    const fixture = createStallFixture();
    try {
      await fixture.server.runFullReindex();
      fixture.reader.append("session:b", historyItem(6, "session:b-6", "user", "six"));

      const result = await fixture.server.runDeltaReindex();

      expect(result.summary).toBe("held back 1 previously failed session(s)");
      const status = await getJson(fixture.server, "/admin/status");
      const runs = status.runs as { latest: Record<string, unknown>; recent: Array<Record<string, unknown>> };
      expect(runs.latest).toEqual(expect.objectContaining({ status: "done", errorCount: 0, heldBackCount: 1 }));
      expect(runs.recent[0]).toEqual(expect.objectContaining({ heldBackCount: 1 }));
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("an unreadable catalogue row neither counts as a failed read nor fills the run history", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "first")]);
    try {
      await fixture.server.runFullReindex();
      const runsBefore = runRowCount(fixture.db);
      fixture.reader.malformedCatalogKeys.add("session:a");

      // The live trigger asks after every turn of the chat.
      const outcomes: unknown[] = [];
      for (let turn = 2; turn <= 7; turn += 1) {
        fixture.reader.append("session:a", historyItem(turn, `a-${turn}`, "user", `turn ${turn}`));
        const live = await postJson(fixture.server, "/ingest/reindex-scope", { scope: "session", sessionKey: "session:a" });
        outcomes.push((live.body as { outcome?: unknown }).outcome);
      }

      expect(outcomes).toEqual(["failed", ...Array(5).fill("still_failing")]);
      expect(runRowCount(fixture.db)).toBe(runsBefore + 1);
      expect(failureRows(fixture.db)).toEqual([
        expect.objectContaining({ error_code: "catalog_rev_invalid", attempts: 0 }),
      ]);

      // Its first failed history read once the row reads again backs off an hour.
      fixture.reader.malformedCatalogKeys.delete("session:a");
      failNextHistoryRead(fixture.reader, "session:a", () =>
        new GatewayReaderHttpError(500, "/sessions/session%3Aa/history"));
      const failed = await postJson(fixture.server, "/ingest/reindex-scope", { scope: "session", sessionKey: "session:a" });
      expect(failed.body).toEqual(expect.objectContaining({ outcome: "failed" }));
      const mark = failureRows(fixture.db)[0]!;
      expect(mark).toEqual(expect.objectContaining({ error_code: "gateway_reader_http_500", attempts: 1 }));
      expect(backoffMs(mark)).toBe(HOUR_MS);

      // While it is held back, an unreadable row leaves that mark, its backoff
      // and its reason, as they were: in the live trigger and in a sweep.
      fixture.reader.malformedCatalogKeys.add("session:a");
      const live = await postJson(fixture.server, "/ingest/reindex-scope", { scope: "session", sessionKey: "session:a" });
      expect(live.body).toEqual(expect.objectContaining({ ok: true, outcome: "still_failing" }));
      await fixture.server.runDeltaReindex();
      expect(failureRows(fixture.db)).toEqual([mark]);
    } finally {
      await closeServer(fixture.server);
      fixture.close();
    }
  });

  it("an unreadable catalogue row in the hourly runs does not lengthen a later history failure's backoff", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    for (const key of ["session:a", "session:b"]) fixture.reader.addSession(key, fiveMessages(key));
    try {
      await fixture.server.runFullReindex();
      fixture.reader.malformedCatalogKeys.add("session:b");
      for (let run = 0; run < 6; run += 1) await fixture.server.runDeltaReindex();
      expect(failureRows(fixture.db)).toEqual([
        expect.objectContaining({ error_code: "catalog_row_invalid", attempts: 0 }),
      ]);

      fixture.reader.malformedCatalogKeys.delete("session:b");
      fixture.reader.append("session:b", historyItem(6, "session:b-6", "user", "six"));
      failNextHistoryRead(fixture.reader, "session:b", () =>
        new GatewayReaderHttpError(500, "/sessions/session%3Ab/history"));
      await fixture.server.runDeltaReindex();

      const mark = failureRows(fixture.db)[0]!;
      expect(mark).toEqual(expect.objectContaining({ error_code: "gateway_reader_http_500", attempts: 1 }));
      expect(backoffMs(mark)).toBe(HOUR_MS);
    } finally {
      fixture.close();
    }
  });

  it("a session that failed before a catalogue restart is not also counted as held back", async () => {
    const fixture = createFixture({ catalogPageSize: 1 });
    for (const key of ["session:a", "session:b", "session:c"]) fixture.reader.addSession(key, fiveMessages(key));
    try {
      await fixture.server.runFullReindex();
      for (const key of ["session:b", "session:c"]) {
        fixture.reader.append(key, historyItem(6, `${key}-6`, "user", "six"));
      }
      failNextHistoryRead(fixture.reader, "session:b", () =>
        new GatewayReaderHttpError(500, "/sessions/session%3Ab/history"));
      fixture.reader.rejectCatalogCursorOnce = "2";
      const readsBefore = historyCallsFor(fixture.reader, "session:b").length;

      const result = await fixture.server.runDeltaReindex();

      expect(result).toEqual(expect.objectContaining({ ok: true, errors: 2, heldBack: 0 }));
      expect(result.summary).not.toContain("held back");
      expect(historyCallsFor(fixture.reader, "session:b")).toHaveLength(readsBefore + 1);
      expect(messageCount(fixture.db, "session:c")).toBe(6);
    } finally {
      fixture.close();
    }
  });
});

describe("history locator and cursor across gateway builds", () => {
  it("advances past a window that renders nothing when the gateway sends throughSeq", async () => {
    const fixture = createStallFixture();
    fixture.reader.emitThroughSeq = true;
    try {
      await fixture.server.runFullReindex();

      expect(historyCallsFor(fixture.reader, "session:b")).toEqual([0, 2, 4]);
      expect(fixture.db.prepare(
        "SELECT seq FROM search_documents WHERE type = 'session_message' AND session_key = 'session:b' ORDER BY seq",
      ).all()).toEqual([{ seq: 1 }, { seq: 2 }, { seq: 5 }]);
      expect(sessionCursor(fixture.db, "session:b")).toEqual(
        expect.objectContaining({ lastSeq: 5, complete: true }),
      );
      expect(failureRows(fixture.db)).toEqual([]);
      expect(latestRun(fixture.db).error_count).toBe(0);
    } finally {
      fixture.close();
    }
  });

  it("reads the locator a pre-rename gateway sends as __openclaw", async () => {
    const fixture = createFixture();
    fixture.reader.addSession("session:legacy", [
      historyItem(1, "legacy-1", "user", "older gateway"),
      historyItem(2, "legacy-2", "assistant", "still indexed"),
    ]);
    fixture.reader.servedItems.set("session:legacy", ({ __playerOne, ...item }) => ({
      ...item,
      __openclaw: __playerOne,
    }));
    try {
      await fixture.server.runFullReindex();

      expect(fixture.db.prepare(
        "SELECT seq, entry_id FROM search_documents WHERE type = 'session_message' ORDER BY seq",
      ).all()).toEqual([
        { seq: 1, entry_id: "legacy-1" },
        { seq: 2, entry_id: "legacy-2" },
      ]);
    } finally {
      fixture.close();
    }
  });

  it("fails a multi-page session whose items carry no locator it can read, and indexes the rest", async () => {
    // The mai shape: a page of 997 items for a limit of 1000 with hasMore true,
    // none of them carrying the locator this build reads.
    const fixture = createFixture({ catalogPageSize: 1, historyPageSize: 2 });
    for (const key of ["session:a", "session:b", "session:c"]) fixture.reader.addSession(key, fiveMessages(key));
    fixture.reader.servedItems.set("session:b", ({ __playerOne, ...item }) => ({
      ...item,
      __futureName: __playerOne,
    }));
    try {
      const result = await fixture.server.runFullReindex();

      expect(result.ok).toBe(true);
      expect(latestRun(fixture.db)).toEqual(expect.objectContaining({ status: "done", error_count: 1 }));
      expect(historyCallsFor(fixture.reader, "session:b")).toEqual([0]);
      expect(sessionCursor(fixture.db, "session:b")?.complete).not.toBe(true);
      expect(messageCount(fixture.db, "session:a")).toBe(5);
      expect(messageCount(fixture.db, "session:c")).toBe(5);
      expect(failureRows(fixture.db)).toEqual([
        expect.objectContaining({ scope_key: "session:session:b", error_code: "gateway_history_locator_missing" }),
      ]);
    } finally {
      fixture.close();
    }
  });

  it("never marks a session complete when its items carry no locator it can read", async () => {
    // mai, 2026-10-15 00:13 to 15:24 UTC: the gateway sent __playerOne, the
    // indexer read __openclaw, and every one-page session was stored complete
    // with no message documents, never to be read again while its rev held.
    const fixture = createFixture();
    fixture.reader.addSession("session:a", [historyItem(1, "a-1", "user", "readable")]);
    fixture.reader.addSession("session:b", [
      historyItem(1, "b-1", "user", "unreadable"),
      historyItem(2, "b-2", "assistant", "unreadable too"),
    ]);
    fixture.reader.servedItems.set("session:b", ({ __playerOne, ...item }) => ({
      ...item,
      __futureName: __playerOne,
    }));
    try {
      const result = await fixture.server.runFullReindex();

      expect(result.ok).toBe(true);
      expect(messageCount(fixture.db, "session:a")).toBe(1);
      expect(sessionCursor(fixture.db, "session:b")?.complete).not.toBe(true);
      expect(failureRows(fixture.db)).toEqual([
        expect.objectContaining({
          scope_key: "session:session:b",
          error_code: "gateway_history_locator_missing",
        }),
      ]);
    } finally {
      fixture.close();
    }
  });
});

describe("query tokenisation", () => {
  it("keeps a numeric trailing token exact", () => {
    expect(toFtsQuery("mission #1")).toBe('"mission" "1"');
  });

  it("supports the OR recall form", () => {
    expect(toFtsQuery("invoice payment", true)).toBe('"invoice" OR "payment"*');
  });
});

type StoredSession = {
  catalog: SessionCatalogEntry;
  items: SessionHistoryItem[];
  reports: SessionCompactionReport[];
  skippedReports: SkippedSessionReport[];
};

class FakeGatewayReader implements GatewayHistoryReader {
  readonly sessions = new Map<string, StoredSession>();
  readonly catalogCalls: Array<string | undefined> = [];
  readonly exactCalls: string[] = [];
  readonly historyCalls: Array<{ sessionKey: string; after: number }> = [];
  readonly reportCalls: string[] = [];
  failCatalogCursorOnce?: string;
  failReportsFor?: string;
  /** A session the catalogue lists whose history route answers 404. */
  historyGoneFor?: string;
  /** Serve catalog rows with no `reportsRev`, as an older runtime would. */
  dropReportsRev = false;
  catalogKeys?: string[];
  /**
   * Seqs a session occupies that render nothing, like the gateway's suppressed
   * model and effort markers: they use up a page window but are never served.
   */
  readonly hiddenSeqs = new Map<string, Set<number>>();
  /** Send `throughSeq` on history pages, as a gateway with the forward-cursor field does. */
  emitThroughSeq = false;
  /** An error a session's history route throws instead of answering. */
  readonly historyErrors = new Map<string, () => Error>();
  /** Rewrites each served item, e.g. to the locator key another gateway build uses. */
  readonly servedItems = new Map<string, (item: SessionHistoryItem) => SessionHistoryItem>();
  /** The gateway went down after the catalogue page was served. */
  downAfterCatalog = false;
  /** The whole gateway is down: every route refuses the connection until it restarts. */
  gatewayDown = false;
  /** A gateway older than the `searchable` marks says nothing about them. */
  searchableMarks = true;
  /** Sessions whose history read takes the whole gateway down, as a crash or a long block would. */
  readonly crashesGatewayFor = new Set<string>();
  /** A catalogue cursor answered once with a 400, as for an agent deleted mid-walk. */
  rejectCatalogCursorOnce?: string;
  /** A catalogue cursor the gateway answers with a 400 every time. */
  rejectCatalogCursorAlways?: string;
  /** Sessions whose catalogue row arrives malformed. */
  readonly malformedCatalogKeys = new Set<string>();
  /** A catalogue cursor whose page names itself as the next cursor, so the walk cannot move on. */
  stuckCatalogCursor?: string;
  private catalogPause?: {
    cursor: string;
    entered: () => void;
    released: Promise<void>;
  };
  private historyPause?: {
    sessionKey: string;
    after: number;
    entered: () => void;
    released: Promise<void>;
  };

  constructor(
    private readonly catalogPageSize = 2,
    private readonly historyPageSize = 2,
  ) {}

  addSession(
    sessionKey: string,
    items: SessionHistoryItem[],
    options: { title?: string | null; lineage?: string; rev?: string } = {},
  ): void {
    this.sessions.set(sessionKey, {
      catalog: {
        sessionKey,
        sessionId: `id-${sessionKey}`,
        updatedAt: 1_700_000_000_000,
        rev: options.rev ?? "rev-1",
        reportsRev: "reports-0",
        lineage: options.lineage ?? "lineage-1",
        title: options.title ?? sessionKey,
        excluded: false,
        publicChat: false,
      },
      items,
      reports: [],
      skippedReports: [],
    });
  }

  append(sessionKey: string, item: SessionHistoryItem): void {
    const session = this.required(sessionKey);
    session.items.push(item);
    session.catalog.rev = nextRev(session.catalog.rev);
    session.catalog.updatedAt += 1;
  }

  rewrite(sessionKey: string, lineage: string, items: SessionHistoryItem[]): void {
    const session = this.required(sessionKey);
    session.items = items;
    session.catalog.lineage = lineage;
    session.catalog.rev = nextRev(session.catalog.rev);
    session.catalog.updatedAt += 1;
  }

  rename(sessionKey: string, title: string): void {
    const session = this.required(sessionKey);
    session.catalog.title = title;
    session.catalog.updatedAt += 1;
  }

  /** The runtime starts calling the chat public (its agent was jailed, or a mark was found). */
  markPublic(sessionKey: string): void {
    const session = this.required(sessionKey);
    session.catalog.publicChat = true;
  }

  /** The runtime names the chat as one phone calls were held in; its revision does not move. */
  markPhoneCalls(sessionKey: string): void {
    this.required(sessionKey).catalog.phoneCalls = true;
  }

  unmarkPhoneCalls(sessionKey: string): void {
    delete this.required(sessionKey).catalog.phoneCalls;
  }

  exclude(sessionKey: string): void {
    const session = this.required(sessionKey);
    session.catalog.excluded = true;
    session.catalog.rev = nextRev(session.catalog.rev);
  }

  remove(sessionKey: string): void {
    this.sessions.delete(sessionKey);
  }

  /** Mirrors the runtime: changing the visible report set moves `reportsRev`. */
  setReports(sessionKey: string, reports: SessionCompactionReport[]): void {
    const session = this.required(sessionKey);
    session.catalog.reportsRev = `reports-${reports.length}:${
      reports.map((entry) => entry.operationId).join(",") || "none"
    }`;
    session.reports = reports;
  }

  setSkippedReports(sessionKey: string, skipped: SkippedSessionReport[]): void {
    this.required(sessionKey).skippedReports = skipped;
  }

  /** Park the next history read of `sessionKey` after `after` until released. */
  pauseHistoryOnce(sessionKey: string, after: number): { entered: Promise<void>; release: () => void } {
    const gate = createGate();
    this.historyPause = { sessionKey, after, entered: gate.markEntered, released: gate.released };
    return { entered: gate.entered, release: gate.release };
  }

  pauseCatalogCursorOnce(cursor: string): { entered: Promise<void>; release: () => void } {
    let markEntered = (): void => undefined;
    const entered = new Promise<void>((resolve) => {
      markEntered = () => resolve();
    });
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    this.catalogPause = { cursor, entered: markEntered, released };
    return { entered, release };
  }

  /** The supervisor brings the gateway back up. */
  restart(): void {
    this.gatewayDown = false;
  }

  async listCatalogPage(cursor?: string) {
    this.catalogCalls.push(cursor);
    if (this.gatewayDown) throw connectionRefused();
    if (this.rejectCatalogCursorAlways !== undefined && this.rejectCatalogCursorAlways === cursor) {
      throw new GatewayReaderHttpError(400, "/sessions/catalog");
    }
    if (this.failCatalogCursorOnce !== undefined && this.failCatalogCursorOnce === cursor) {
      this.failCatalogCursorOnce = undefined;
      throw new Error("catalog_interrupted");
    }
    if (this.rejectCatalogCursorOnce !== undefined && this.rejectCatalogCursorOnce === cursor) {
      this.rejectCatalogCursorOnce = undefined;
      throw new GatewayReaderHttpError(400, "/sessions/catalog");
    }
    const pause = this.catalogPause;
    if (pause && pause.cursor === cursor) {
      this.catalogPause = undefined;
      pause.entered();
      await pause.released;
    }
    const offset = cursor ? Number.parseInt(cursor, 10) : 0;
    const source = this.catalogKeys === undefined
      ? [...this.sessions.values()]
      : this.catalogKeys.flatMap((key) => {
          const session = this.sessions.get(key);
          return session ? [session] : [];
        });
    const rows = source
      .map((session) => this.catalogRow(session))
      .sort((left, right) => left.sessionKey.localeCompare(right.sessionKey));
    const pageRows = rows.slice(offset, offset + this.catalogPageSize);
    const next = offset + pageRows.length;
    const sessions = pageRows.filter((row) => !this.malformedCatalogKeys.has(row.sessionKey));
    const invalidRows = pageRows
      .filter((row) => this.malformedCatalogKeys.has(row.sessionKey))
      .map((row) => ({ sessionKey: row.sessionKey, reason: "catalog_rev_invalid" }));
    return {
      sessions,
      ...(this.searchableMarks ? { searchableMarks: true as const } : {}),
      ...(invalidRows.length > 0 ? { invalidRows } : {}),
      ...(this.stuckCatalogCursor !== undefined && this.stuckCatalogCursor === cursor
        ? { nextCursor: cursor }
        : next < rows.length ? { nextCursor: String(next) } : {}),
    };
  }

  async getCatalogSession(sessionKey: string) {
    this.exactCalls.push(sessionKey);
    if (this.downAfterCatalog || this.gatewayDown) throw connectionRefused();
    if (this.malformedCatalogKeys.has(sessionKey)) throw new Error("catalog_rev_invalid");
    const session = this.sessions.get(sessionKey);
    return session ? this.catalogRow(session) : null;
  }

  async readHistoryPage(sessionKey: string, after: number): Promise<SessionHistoryPage> {
    this.historyCalls.push({ sessionKey, after });
    const pause = this.historyPause;
    if (pause && pause.sessionKey === sessionKey && pause.after === after) {
      this.historyPause = undefined;
      pause.entered();
      await pause.released;
    }
    if (this.downAfterCatalog || this.gatewayDown) throw connectionRefused();
    if (this.crashesGatewayFor.has(sessionKey)) {
      this.gatewayDown = true;
      throw connectionRefused();
    }
    const failure = this.historyErrors.get(sessionKey);
    if (failure) throw failure();
    if (this.historyGoneFor === sessionKey) {
      throw new GatewayReaderHttpError(404, `/sessions/${encodeURIComponent(sessionKey)}/history`);
    }
    const session = this.required(sessionKey);
    const remaining = session.items.filter((item) => itemSeq(item) > after);
    // The page window is a run of seqs; rows that render nothing still use it up.
    const window = remaining.slice(0, this.historyPageSize);
    const hidden = this.hiddenSeqs.get(sessionKey);
    const serve = this.servedItems.get(sessionKey) ?? ((item: SessionHistoryItem) => item);
    const items = window.filter((item) => !hidden?.has(itemSeq(item))).map(serve);
    const latestSeq = session.items.reduce((maximum, item) => Math.max(maximum, itemSeq(item)), 0);
    const lastInspected = window.at(-1);
    return {
      sessionKey,
      items,
      hasMore: remaining.length > window.length,
      rev: session.catalog.rev,
      lineage: session.catalog.lineage,
      totalCount: session.items.length,
      latestSeq,
      ...(this.emitThroughSeq
        ? { throughSeq: lastInspected ? itemSeq(lastInspected) : after }
        : {}),
    };
  }

  async readReports(sessionKey: string) {
    this.reportCalls.push(sessionKey);
    if (this.downAfterCatalog || this.gatewayDown) throw connectionRefused();
    if (this.failReportsFor === sessionKey) {
      throw new Error("gateway_reader_http_500:/sessions/reports");
    }
    const session = this.required(sessionKey);
    return {
      sessionKey,
      reports: session.reports.map((entry) => ({ ...entry })),
      skippedReports: session.skippedReports.map((entry) => ({ ...entry })),
      eventuallyConsistent: true as const,
    };
  }

  private catalogRow(session: StoredSession): SessionCatalogEntry {
    return { ...session.catalog, ...(this.dropReportsRev ? { reportsRev: null } : {}) };
  }

  private required(sessionKey: string): StoredSession {
    const session = this.sessions.get(sessionKey);
    if (!session) throw new Error(`missing fake session: ${sessionKey}`);
    return session;
  }
}

class GeneratedReader implements GatewayHistoryReader {
  historyCalls = 0;
  maxItemsReturned = 0;

  constructor(
    private readonly total: number,
    private readonly pageSize: number,
    private readonly bodySize: number,
  ) {}

  async listCatalogPage() {
    return { sessions: [this.catalog()], searchableMarks: true as const };
  }

  async getCatalogSession(sessionKey: string) {
    return sessionKey === "session:generated" ? this.catalog() : null;
  }

  async readHistoryPage(sessionKey: string, after: number): Promise<SessionHistoryPage> {
    this.historyCalls += 1;
    const end = Math.min(this.total, after + this.pageSize);
    const items = Array.from({ length: Math.max(0, end - after) }, (_, index) => {
      const seq = after + index + 1;
      return historyItem(seq, `generated-${seq}`, "user", `${seq}:${"x".repeat(this.bodySize)}`);
    });
    this.maxItemsReturned = Math.max(this.maxItemsReturned, items.length);
    return {
      sessionKey,
      items,
      hasMore: end < this.total,
      rev: "generated-rev",
      lineage: "generated-lineage",
      totalCount: this.total,
      latestSeq: this.total,
    };
  }

  async readReports(sessionKey: string) {
    return {
      sessionKey,
      reports: [],
      skippedReports: [],
      eventuallyConsistent: true as const,
    };
  }

  private catalog(): SessionCatalogEntry {
    return {
      sessionKey: "session:generated",
      sessionId: "generated",
      updatedAt: 1_700_000_000_000,
      rev: "generated-rev",
      reportsRev: "generated-reports-rev",
      lineage: "generated-lineage",
      title: "Generated",
      excluded: false,
      publicChat: false,
    };
  }
}

function createFixture(options: { catalogPageSize?: number; historyPageSize?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-indexer-gateway-"));
  tempDirs.add(root);
  const stateDir = path.join(root, "state");
  // Skills live under the CONFIG HOME, not the state dir (#751).
  const configHome = path.join(root, "config-home");
  fs.mkdirSync(path.join(stateDir, "skills"), { recursive: true });
  const configPath = path.join(root, "1p.json");
  fs.writeFileSync(configPath, "{}");
  const db = openDatabase(path.join(root, "search.db"));
  ensureSchema(db);
  const reader = new FakeGatewayReader(options.catalogPageSize, options.historyPageSize);
  const config: SearchIndexerConfig = {
    port: 0,
    apiKey: "",
    dbPath: path.join(root, "search.db"),
    gatewayUrl: "http://gateway:18789",
    gatewayApiKeyFile: path.join(root, "history-read.token"),
    gatewayRequestTimeoutMs: 1_000,
    sessionPaceMs: 0,
    playerOneConfigPath: configPath,
    playerOneStateDir: stateDir,
    playerOneConfigHome: configHome,
    pluginDbPath: path.join(root, "missing-plugin.db"),
    workspaceBasePath: path.join(root, "workspaces"),
    homeDir: path.join(root, "home"),
    logLevel: "error",
    reindexIntervalMs: 0,
    fullSweepRetryDelayMs: 0,
  };
  const server = createServer({ config, db, gatewayReader: reader });
  return {
    root,
    db,
    reader,
    config,
    server,
    close: () => db.close(),
  };
}

function historyItem(
  seq: number,
  id: string,
  role: string,
  content: string,
  ts = 1_700_000_000_000 + seq,
  turnNo?: number,
  kind?: string,
): SessionHistoryItem {
  return {
    role,
    content,
    __playerOne: {
      id,
      seq,
      ts,
      ...(turnNo === undefined ? {} : { turnNo }),
      ...(kind ? { kind } : {}),
    },
  };
}

/** The runtime's current record shape: native-compaction sourced, no
 *  reportEntryId, nullable covered range. */
function report(sessionKey: string, operationId: string): SessionCompactionReport {
  return {
    sessionKey,
    operationId,
    compactionEntryId: "compact-1",
    coveredRange: {
      firstEntryId: "entry-1",
      lastEntryId: "entry-8",
      firstTurnNo: 2,
      lastTurnNo: 8,
      fromTs: 1_700_000_000_001,
      toTs: 1_700_000_000_008,
    },
    report: `Summary for ${operationId}`,
    createdAt: "2026-08-02T12:00:00.000Z",
  };
}

function itemSeq(item: SessionHistoryItem): number {
  return Number((item.__playerOne as Record<string, unknown> | undefined)?.seq ?? 0);
}

function nextRev(value: string): string {
  const match = /^(.*?)(\d+)$/.exec(value);
  return match ? `${match[1]}${Number(match[2]) + 1}` : `${value}-next`;
}

function countRows(db: Database, predicate: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM search_documents WHERE ${predicate}`).get();
  return Number(row?.n ?? 0);
}

/** What the HTTP client rejects with when the gateway's port is closed. */
function connectionRefused(): Error {
  return Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:18789"), {
    code: "ECONNREFUSED",
  });
}

function latestRun(db: Database): {
  status: string;
  error_count: number;
  error_text: string | null;
} {
  return db.prepare(
    "SELECT status, error_count, error_text FROM search_sync_runs ORDER BY rowid DESC LIMIT 1",
  ).get() as { status: string; error_count: number; error_text: string | null };
}

type FailureRow = {
  scope_key: string;
  error_code: string;
  item_rev: string | null;
  attempts: number;
  first_failed_at: string;
  last_failed_at: string;
  next_retry_at: string;
};

function failureRows(db: Database): FailureRow[] {
  return db.prepare(
    `SELECT scope_key, error_code, item_rev, attempts, first_failed_at, last_failed_at, next_retry_at
       FROM search_index_failures ORDER BY scope_key`,
  ).all() as FailureRow[];
}

function backoffMs(row: FailureRow): number {
  return Date.parse(row.next_retry_at) - Date.parse(row.last_failed_at);
}

/** Pretend the failure marks were written long enough ago that their backoff has run out. */
function expireBackoff(db: Database): void {
  db.prepare("UPDATE search_index_failures SET next_retry_at = ?").run(
    new Date(Date.now() - 1_000).toISOString(),
  );
}

function runRowCount(db: Database): number {
  return Number(db.prepare("SELECT COUNT(*) AS n FROM search_sync_runs").get()?.n ?? 0);
}

/** How many sessions the latest run held back, from its run row. */
function latestHeldBack(db: Database): number {
  const row = db.prepare(
    "SELECT held_back_count FROM search_sync_runs ORDER BY rowid DESC LIMIT 1",
  ).get();
  return Number(row?.held_back_count ?? 0);
}

/** The session's next history read throws `error`; the read after it is served normally. */
function failNextHistoryRead(reader: FakeGatewayReader, sessionKey: string, error: () => Error): void {
  reader.historyErrors.set(sessionKey, () => {
    reader.historyErrors.delete(sessionKey);
    return error();
  });
}

function sessionCursor(db: Database, sessionKey: string): Record<string, unknown> | null {
  const row = db.prepare(
    "SELECT cursor_value FROM search_sync_cursors WHERE source = ?",
  ).get(`session:${sessionKey}`);
  return row?.cursor_value == null ? null : JSON.parse(String(row.cursor_value));
}

function historyCallsFor(reader: FakeGatewayReader, sessionKey: string): number[] {
  return reader.historyCalls
    .filter((call) => call.sessionKey === sessionKey)
    .map((call) => call.after);
}

function messageCount(db: Database, sessionKey: string): number {
  return countRows(db, `type = 'session_message' AND session_key = '${sessionKey}'`);
}

/**
 * A plugin DB with two workspaces (wsA holds a.md and locked/inner.md, wsB
 * holds b.md) and one job with one task.
 */
function createBrokenSourcesPluginDb(root: string): { pluginDbPath: string; wsA: string; wsB: string } {
  const pluginDbPath = path.join(root, "plugin.db");
  const wsA = path.join(root, "wsA");
  const wsB = path.join(root, "wsB");
  fs.mkdirSync(path.join(wsA, "locked"), { recursive: true });
  fs.writeFileSync(path.join(wsA, "a.md"), "a");
  fs.writeFileSync(path.join(wsA, "locked", "inner.md"), "inner");
  fs.mkdirSync(wsB, { recursive: true });
  fs.writeFileSync(path.join(wsB, "b.md"), "b");
  const plugin = openDatabase(pluginDbPath);
  plugin.exec("CREATE TABLE workspaces (id TEXT PRIMARY KEY, slug TEXT, name TEXT, description TEXT, localPath TEXT)");
  plugin.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, title TEXT, status TEXT, createdAt TEXT, updatedAt TEXT)");
  plugin.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, jobId TEXT, runId TEXT, title TEXT)");
  plugin.prepare("INSERT INTO workspaces VALUES (?, ?, ?, ?, ?)").run("wsA", "a", "A", "", wsA);
  plugin.prepare("INSERT INTO workspaces VALUES (?, ?, ?, ?, ?)").run("wsB", "b", "B", "", wsB);
  plugin.prepare("INSERT INTO jobs VALUES (?, ?, ?, ?, ?)").run("job-1", "A job", "open", null, null);
  plugin.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?)").run("task-1", "job-1", "run-1", "A task");
  plugin.close();
  return { pluginDbPath, wsA, wsB };
}

function createGate(): {
  entered: Promise<void>;
  markEntered: () => void;
  released: Promise<void>;
  release: () => void;
} {
  let markEntered = (): void => undefined;
  const entered = new Promise<void>((resolve) => {
    markEntered = () => resolve();
  });
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    release = () => resolve();
  });
  return { entered, markEntered, released, release };
}

/** Five plain messages, seqs 1 to 5. */
function fiveMessages(sessionKey: string): SessionHistoryItem[] {
  return [1, 2, 3, 4, 5].map((seq) =>
    historyItem(seq, `${sessionKey}-${seq}`, "user", `${sessionKey} message ${seq}`),
  );
}

/**
 * Three sessions, one catalogue row per page, two history rows per page. Seqs 3
 * and 4 of session:b render nothing, so from a gateway that sends no
 * `throughSeq` its window after seq 2 comes back empty with `hasMore`: the
 * history-cursor stall, reached the way the gateway can really reach it.
 */
function createStallFixture() {
  const fixture = createFixture({ catalogPageSize: 1, historyPageSize: 2 });
  for (const key of ["session:a", "session:b", "session:c"]) {
    fixture.reader.addSession(key, fiveMessages(key));
  }
  fixture.reader.hiddenSeqs.set("session:b", new Set([3, 4]));
  return fixture;
}

const HOUR_MS = 60 * 60 * 1000;

async function getSearchHits(
  server: ReturnType<typeof createServer>,
  query: string,
): Promise<Array<Record<string, unknown>>> {
  await listen(server);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/search?q=${encodeURIComponent(query)}`, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => {
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve(payload.hits ?? []);
        } catch (error) {
          reject(error);
        }
      });
    }).on("error", reject);
  });
}

async function getJson(
  server: ReturnType<typeof createServer>,
  pathname: string,
): Promise<Record<string, unknown>> {
  await listen(server);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}${pathname}`, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          reject(error);
        }
      });
    }).on("error", reject);
  });
}

async function postJson(
  server: ReturnType<typeof createServer>,
  pathname: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  await listen(server);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return await new Promise((resolve, reject) => {
    const request = http.request(
      { host: "127.0.0.1", port, path: pathname, method: "POST", headers: { "content-type": "application/json" } },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : null });
        });
      },
    );
    request.on("error", reject);
    request.end(JSON.stringify(body));
  });
}

function listen(server: ReturnType<typeof createServer>): Promise<void> {
  if (server.listening) return Promise.resolve();
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
