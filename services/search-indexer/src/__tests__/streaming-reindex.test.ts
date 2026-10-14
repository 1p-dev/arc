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

const tempDirs = new Set<string>();

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

describe("gateway-backed streaming reindex", () => {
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
    // host.example.com, 0.3.162 to 0.3.245: the catalogue listed `agent:team-miles`, the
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
  private catalogPause?: {
    cursor: string;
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

  async listCatalogPage(cursor?: string) {
    this.catalogCalls.push(cursor);
    if (this.failCatalogCursorOnce !== undefined && this.failCatalogCursorOnce === cursor) {
      this.failCatalogCursorOnce = undefined;
      throw new Error("catalog_interrupted");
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
    const sessions = rows.slice(offset, offset + this.catalogPageSize);
    const next = offset + sessions.length;
    return {
      sessions,
      ...(next < rows.length ? { nextCursor: String(next) } : {}),
    };
  }

  async getCatalogSession(sessionKey: string) {
    this.exactCalls.push(sessionKey);
    const session = this.sessions.get(sessionKey);
    return session ? this.catalogRow(session) : null;
  }

  async readHistoryPage(sessionKey: string, after: number): Promise<SessionHistoryPage> {
    this.historyCalls.push({ sessionKey, after });
    if (this.historyGoneFor === sessionKey) {
      throw new GatewayReaderHttpError(404, `/sessions/${encodeURIComponent(sessionKey)}/history`);
    }
    const session = this.required(sessionKey);
    const remaining = session.items.filter((item) => itemSeq(item) > after);
    const items = remaining.slice(0, this.historyPageSize);
    const latestSeq = session.items.reduce((maximum, item) => Math.max(maximum, itemSeq(item)), 0);
    return {
      sessionKey,
      items,
      hasMore: remaining.length > items.length,
      rev: session.catalog.rev,
      lineage: session.catalog.lineage,
      totalCount: session.items.length,
      latestSeq,
    };
  }

  async readReports(sessionKey: string) {
    this.reportCalls.push(sessionKey);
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
    return { sessions: [this.catalog()] };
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
