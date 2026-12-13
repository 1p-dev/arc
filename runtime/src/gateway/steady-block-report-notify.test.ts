import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPEN_WAIT_MAX_AGE_MS, OPEN_WAIT_SCAN, REPORT_WAIT_MS } from "../agents/open-wait-check.js";
import type { SessionEndRow } from "../agents/session-end-notice.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import type { PlayerOneConfig } from "../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { findSessionEntriesByLabel } from "../config/sessions/store.js";
import { PlayerOneSchema } from "../config/zod-schema.js";
import {
  resetCpuProfileCaptureForTests,
  runningCpuProfileCapture,
  setCpuProfilesDirForTests,
  stopCpuProfileCapture,
} from "../infra/cpu-profile-capture.js";
import {
  STEADY_BLOCK_TRIGGER_MS,
  observeSteadyLoopLag,
  registerSteadyReportListener,
  resetSteadyBlockProfilerForTests,
} from "../infra/steady-block-profiler.js";
import { ARC, arcServiceDeps, memoryJournal } from "../journal/journal.test-helpers.js";
import { markOpenWaitsEscalated, markOpenWaitsTold, readOpenWaitMarks, readOpenWaits } from "../journal/open-waits.js";
import { appendJournalEntry, queryJournal } from "../journal/service.js";
import { findOpenWaitSubscribers } from "../journal/wait-subscribers.js";
import { inWriteTransaction } from "../journal/write-entry.js";
import { checkOpenWaitsAtRunEnd, type OpenWaitCheckDeps } from "./open-wait-check.js";
import {
  STEADY_BLOCK_REPORT_HEADLINE,
  STEADY_BLOCK_REPORT_REF,
  formatSteadyBlockReportPointer,
  notifySteadyBlockReport,
  resolveReportOwnerSessionKey,
  sanitizeReportFileName,
  steadyBlockFallbackTaskId,
  type OwnerLookupMatch,
  type SteadyBlockReportNotifyDeps,
} from "./steady-block-report-notify.js";
import { wakeWaiters, type WakeWaitersDeps } from "./wait-wakes.js";

/**
 * Open work surfaces slice S4: steady-block recorder report waking through S3's
 * real `wakeWaiters`, `diagnostics.reportOwner` fallback (key and label via
 * indexed `sessions.db` lookup), privacy invariants, per-report wake keys,
 * 0-block owner skip, halted owner refusal and 24 h report-wait staleness.
 */

const T0 = Date.parse("2026-12-01T03:26:34.512Z");
const LEAD_KEY = ARC.manager.sessionKey;
const LEAD_LABEL = "arc-abcdef012345:lead";
const SUBSCRIBER_KEY = ARC.worker1.sessionKey;

const FRAME_OR_PATH_PATTERN =
  /[/\\]| <- |dist\/|src\/|node:|\(native\)|diagnostics\/|cpu-profiles|cloneStore|loopOverRows/;

describe("steady-block report notify (S4)", () => {
  let root = "";
  let dir = "";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "s4-steady-report-"));
    dir = path.join(root, "diagnostics", "cpu-profiles");
    setCpuProfilesDirForTests(dir);
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    resetSteadyBlockProfilerForTests();
    resetCpuProfileCaptureForTests();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeHarness(options?: {
    reportOwner?: string;
    labelMatches?: OwnerLookupMatch[];
    trashedKeys?: ReadonlySet<string>;
    haltedKeys?: ReadonlySet<string>;
    sessionsByKey?: ReadonlyMap<string, { sessionId: string; updatedAt: number; haltedAt?: number }>;
    liveSessions?: ReadonlySet<string>;
    nowMs?: number;
  }) {
    const journal = memoryJournal();
    let nowMs = options?.nowMs ?? T0;
    const serviceDeps = arcServiceDeps(journal.store, () => nowMs);
    const delivered: DeliverSessionInputParams[] = [];
    // Deduplicating delivery matching session-input/store.ts INSERT OR IGNORE on (sessionKey, idempotencyKey).
    const seenKeys = new Set<string>();
    const trashed = options?.trashedKeys ?? new Set<string>();
    const halted = options?.haltedKeys ?? new Set<string>();
    const sessionsByKey =
      options?.sessionsByKey ??
      new Map<string, { sessionId: string; updatedAt: number; haltedAt?: number }>([
        [LEAD_KEY, { sessionId: "lead-gen-1", updatedAt: T0 }],
      ]);
    const liveSessions = options?.liveSessions ?? new Set<string>([LEAD_KEY, SUBSCRIBER_KEY]);
    const labelMatches = options?.labelMatches ?? [];

    const isLive = (key: string) => liveSessions.has(key) && !trashed.has(key) && !halted.has(key);

    const wakeDeps: WakeWaitersDeps = {
      now: () => nowMs,
      canonicalSessionKey: (key) => key,
      findSubscribers: (params) => findOpenWaitSubscribers(journal.db, params),
      isSessionLive: isLive,
      deliver: async (params) => {
        const dedupeKey = `${params.sessionKey}\0${params.idempotencyKey}`;
        if (seenKeys.has(dedupeKey)) {
          return;
        }
        seenKeys.add(dedupeKey);
        delivered.push(params);
      },
    };

    const deps: SteadyBlockReportNotifyDeps = {
      wakeWaiters: (params) => wakeWaiters(params, wakeDeps),
      readConfig: () =>
        (options?.reportOwner !== undefined
          ? { diagnostics: { reportOwner: options.reportOwner } }
          : {}) as PlayerOneConfig,
      loadSessionByKey: (sessionKey) => {
        const entry = sessionsByKey.get(sessionKey);
        return { canonicalKey: sessionKey, ...(entry ? { entry } : {}) };
      },
      findSessionsByLabel: (_cfg, label) => (label === LEAD_LABEL ? labelMatches : []),
      isOwnerLive: isLive,
      appendJournalEntry: (params) => appendJournalEntry(params, serviceDeps),
    };

    return {
      journal,
      serviceDeps,
      deps,
      delivered,
      setNow: (ms: number) => {
        nowMs = ms;
      },
    };
  }

  it("wakes an open report:steady-block subscriber from writeReport via real wakeWaiters with name, size and count only", async () => {
    const h = makeHarness({ reportOwner: LEAD_KEY, nowMs: T0 });
    const waitEntry = await appendJournalEntry(
      {
        sessionKey: SUBSCRIBER_KEY,
        idemKey: null,
        raw: {
          kind: "status",
          scale: "task",
          urgency: "routine",
          status: "waiting",
          taskId: "T-wait-steady",
          headline: "Standing by for steady-block report",
          note: "Subscribed to steady-block report.",
          waitsOn: { kind: "report", ref: STEADY_BLOCK_REPORT_REF },
        },
      },
      h.serviceDeps,
    );
    expect(waitEntry.ok).toBe(true);
    const waitEntryId = waitEntry.ok ? waitEntry.id : -1;

    let resolveDone!: () => void;
    const notifyDone = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    registerSteadyReportListener(async (notice) => {
      await notifySteadyBlockReport(notice, h.deps);
      resolveDone();
    });

    const t0 = 9_000_000;
    observeSteadyLoopLag(STEADY_BLOCK_TRIGGER_MS, true, undefined, t0);
    observeSteadyLoopLag(STEADY_BLOCK_TRIGGER_MS, true, undefined, t0 + 30_000);
    const running = runningCpuProfileCapture();
    expect(running?.owner).toBe("steady-block");
    observeSteadyLoopLag(1500, true, undefined, t0 + 31_000);
    expect(stopCpuProfileCapture(running?.id ?? "").ok).toBe(true);
    await notifyDone;

    const reports = fs.readdirSync(dir).filter((name) => name.startsWith("steady-blocks-"));
    expect(reports).toHaveLength(1);
    const fileName = reports[0];
    const bytes = fs.statSync(path.join(dir, fileName)).size;

    // Delivered through S3's real wakeWaiters as a `wait-ended` turn keyed per report.
    expect(h.delivered).toHaveLength(1);
    const wake = h.delivered[0];
    expect(wake.sessionKey).toBe(SUBSCRIBER_KEY);
    expect(wake.idempotencyKey).toBe(`wait-ended:${waitEntryId}:${fileName}`);
    expect(wake.input.kind).toBe("system");
    if (wake.input.kind !== "system") {
      throw new Error("expected system input");
    }
    expect(wake.input.type).toBe("wait-ended");

    // Carries file name, byte size and block count only.
    expect(wake.input.text).toContain(fileName);
    expect(wake.input.text).toContain(`${bytes} bytes`);
    expect(wake.input.text).toContain("1 block(s)");
    expect(wake.input.data).toMatchObject({
      report: "steady-block",
      fileName,
      bytes,
      blocks: 1,
      waitKind: "report",
      waitRef: "steady-block",
      entryId: waitEntryId,
      taskId: "T-wait-steady",
    });

    // Privacy invariant: no path segment beyond the file name and no frame label anywhere in delivered text or data.
    expect(wake.input.text).not.toMatch(FRAME_OR_PATH_PATTERN);
    expect(wake.input.text).not.toContain(root);
    expect(JSON.stringify(wake.input.data)).not.toMatch(FRAME_OR_PATH_PATTERN);
    expect(JSON.stringify(wake.input.data)).not.toContain(root);

    // Subscriber matched: NO fallback owner journal entry was written even though diagnostics.reportOwner is set.
    const rows = h.journal.db.prepare("SELECT COUNT(*) AS n FROM journal_entries").get() as { n: number };
    expect(rows.n).toBe(1);
    h.journal.db.close();
  });

  it("wakes a still-open subscriber for a second report within 24 h under a deduplicating queue while collapsing duplicate deliveries of the same report (P2-1)", async () => {
    const h = makeHarness({ reportOwner: LEAD_KEY, nowMs: T0 });
    const waitEntry = await appendJournalEntry(
      {
        sessionKey: SUBSCRIBER_KEY,
        idemKey: null,
        raw: {
          kind: "status",
          scale: "task",
          urgency: "routine",
          status: "waiting",
          taskId: "T-wait-two-reports",
          headline: "Standing by for steady-block reports",
          note: "Subscribed to steady-block reports.",
          waitsOn: { kind: "report", ref: STEADY_BLOCK_REPORT_REF },
        },
      },
      h.serviceDeps,
    );
    expect(waitEntry.ok).toBe(true);
    const waitEntryId = waitEntry.ok ? waitEntry.id : -1;

    const fileA = "steady-blocks-2026-12-01T03-26-34-512Z.txt";
    const fileB = "steady-blocks-2026-12-01T04-26-34-512Z.txt";

    // Report A wakes subscriber; a replay of Report A collapses via idempotency key.
    const resA1 = await notifySteadyBlockReport({ fileName: fileA, bytes: 1100, blocks: 1, atMs: T0 }, h.deps);
    const resA2 = await notifySteadyBlockReport({ fileName: fileA, bytes: 1100, blocks: 1, atMs: T0 + 1_000 }, h.deps);
    expect(resA1).toMatchObject({ outcome: "woken", matched: 1, woken: 1 });
    expect(resA2).toMatchObject({ outcome: "woken", matched: 1, woken: 1 });
    expect(h.delivered).toHaveLength(1);

    // An hour later, Report B arrives while the subscriber's wait entry is still open (< 24 h):
    // it gets its own per-report key and queues a second turn instead of being dropped.
    h.setNow(T0 + 60 * 60_000);
    const resB = await notifySteadyBlockReport(
      { fileName: fileB, bytes: 2400, blocks: 3, atMs: T0 + 60 * 60_000 },
      h.deps,
    );
    expect(resB).toMatchObject({ outcome: "woken", matched: 1, woken: 1 });
    expect(h.delivered).toHaveLength(2);
    expect(h.delivered[0]?.idempotencyKey).toBe(`wait-ended:${waitEntryId}:${fileA}`);
    expect(h.delivered[1]?.idempotencyKey).toBe(`wait-ended:${waitEntryId}:${fileB}`);
    expect(h.delivered[0]?.input.text).toContain(fileA);
    expect(h.delivered[1]?.input.text).toContain(fileB);
    expect(h.delivered[1]?.input.text).toContain("2400 bytes");
    expect(h.delivered[1]?.input.text).toContain("3 block(s)");
    expect(h.delivered[1]?.input.text).not.toMatch(FRAME_OR_PATH_PATTERN);

    // No owner fallback row was created while the subscriber received both reports.
    const rows = h.journal.db.prepare("SELECT COUNT(*) AS n FROM journal_entries").get() as { n: number };
    expect(rows.n).toBe(1);
    h.journal.db.close();
  });

  it("skips the owner fallback on a 0-block report, while still waking explicit subscribers (P3-1)", async () => {
    // 1. No subscriber + owner configured + blocks: 0 => log-only, zero journal entries.
    const noSub = makeHarness({ reportOwner: LEAD_KEY, nowMs: T0 });
    const zeroResult = await notifySteadyBlockReport(
      { fileName: "steady-blocks-2026-12-01T01-52-00-000Z.txt", bytes: 180, blocks: 0, atMs: T0 },
      noSub.deps,
    );
    expect(zeroResult).toEqual({
      outcome: "log-only",
      fileName: "steady-blocks-2026-12-01T01-52-00-000Z.txt",
      bytes: 180,
      blocks: 0,
    });
    const noSubRows = noSub.journal.db.prepare("SELECT COUNT(*) AS n FROM journal_entries").get() as { n: number };
    expect(noSubRows.n).toBe(0);
    noSub.journal.db.close();

    // 2. Explicit subscriber + blocks: 0 => subscriber still wakes (they asked for the next report whatever it caught).
    const withSub = makeHarness({ reportOwner: LEAD_KEY, nowMs: T0 });
    const waitEntry = await appendJournalEntry(
      {
        sessionKey: SUBSCRIBER_KEY,
        idemKey: null,
        raw: {
          kind: "status",
          scale: "task",
          urgency: "routine",
          status: "waiting",
          taskId: "T-wait-zero",
          headline: "Waiting for next report",
          note: "Subscribed even if 0 blocks.",
          waitsOn: { kind: "report", ref: STEADY_BLOCK_REPORT_REF },
        },
      },
      withSub.serviceDeps,
    );
    expect(waitEntry.ok).toBe(true);
    const subResult = await notifySteadyBlockReport(
      { fileName: "steady-blocks-2026-12-01T01-52-00-000Z.txt", bytes: 180, blocks: 0, atMs: T0 },
      withSub.deps,
    );
    expect(subResult).toMatchObject({ outcome: "woken", matched: 1, woken: 1, blocks: 0 });
    expect(withSub.delivered).toHaveLength(1);
    expect(withSub.delivered[0]?.input.text).toContain("0 block(s)");
    withSub.journal.db.close();
  });

  it("defensively strips any directory path segments passed into pointer formatting", () => {
    const pointer = formatSteadyBlockReportPointer({
      fileName: "/home/operator/.1p/diagnostics/cpu-profiles/steady-blocks-2026-12-01T03-26-34-512Z.txt",
      bytes: 4096,
      blocks: 3,
    });
    expect(sanitizeReportFileName("C:\\Users\\alice\\diagnostics\\steady-blocks-1.txt")).toBe("steady-blocks-1.txt");
    expect(pointer).toContain("steady-blocks-2026-12-01T03-26-34-512Z.txt");
    expect(pointer).toContain("4096 bytes");
    expect(pointer).toContain("3 block(s)");
    expect(pointer).not.toMatch(FRAME_OR_PATH_PATTERN);
    expect(pointer).not.toContain("customer");
  });

  it("with no subscriber and diagnostics.reportOwner set by session key, writes one visible waiting entry as the owner", async () => {
    const h = makeHarness({ reportOwner: LEAD_KEY });
    const result = await notifySteadyBlockReport(
      { fileName: "steady-blocks-2026-12-01T03-26-34-512Z.txt", bytes: 2048, blocks: 2, atMs: T0 },
      h.deps,
    );

    expect(result).toMatchObject({
      outcome: "owner-journaled",
      ownerSessionKey: LEAD_KEY,
      taskId: "diagnostics:steady-block:2026-12-01",
      fileName: "steady-blocks-2026-12-01T03-26-34-512Z.txt",
      bytes: 2048,
      blocks: 2,
    });

    // Visible row (runtime = false), waiting status, waitsOn unset, privacy-clean note.
    const page = queryJournal(
      { readerSessionKey: LEAD_KEY, raw: { scope: "branch" }, maxBytes: 16_000 },
      h.serviceDeps,
    );
    expect(page.ok).toBe(true);
    if (page.ok) {
      expect(page.page.entries).toHaveLength(1);
      const entry = page.page.entries[0];
      expect(entry.sessionKey).toBe(LEAD_KEY);
      expect(entry.kind).toBe("status");
      expect(entry.scale).toBe("task");
      expect(entry.status).toBe("waiting");
      expect(entry.taskId).toBe(steadyBlockFallbackTaskId(T0));
      expect(entry.headline).toBe(STEADY_BLOCK_REPORT_HEADLINE);
      expect(entry.waitsOn).toBeUndefined();
      expect(entry.runtime).toBe(false);
      expect(entry.note).toContain("steady-blocks-2026-12-01T03-26-34-512Z.txt");
      expect(entry.note).toContain("2048 bytes");
      expect(entry.note).toContain("2 block(s)");
      expect(entry.note).not.toMatch(FRAME_OR_PATH_PATTERN);
    }

    // Replaying the same file name is idempotent (still one row).
    await notifySteadyBlockReport(
      { fileName: "steady-blocks-2026-12-01T03-26-34-512Z.txt", bytes: 2048, blocks: 2, atMs: T0 },
      h.deps,
    );
    const count = h.journal.db.prepare("SELECT COUNT(*) AS n FROM journal_entries WHERE runtime = 0").get() as {
      n: number;
    };
    expect(count.n).toBe(1);

    // S2's run-end check picks up the unnamed owner entry and turns it back to the owner.
    const delivered: DeliverSessionInputParams[] = [];
    const checkDeps: OpenWaitCheckDeps = {
      now: () => T0 + 60_000,
      readOpenWaits: (sessionKey, nowMs) =>
        readOpenWaits(h.journal.db, { sessionKey, nowMs, maxAgeMs: OPEN_WAIT_MAX_AGE_MS, limit: OPEN_WAIT_SCAN }),
      liveness: () => ({ alive: true }) as const,
      readMarks: (sessionKey, waits) => readOpenWaitMarks(h.journal.db, sessionKey, waits),
      markTold: async (sessionKey, entryIds, at) => {
        inWriteTransaction(h.journal.db, (db) => markOpenWaitsTold(db, { sessionKey, entryIds, at }));
      },
      markEscalated: async (sessionKey, entryIds, at) => {
        inWriteTransaction(h.journal.db, (db) => markOpenWaitsEscalated(db, { sessionKey, entryIds, at }));
      },
      pendingWork: async () => [],
      readRow: () => undefined,
      deliver: async (params) => {
        delivered.push(params);
      },
    };
    const decision = await checkOpenWaitsAtRunEnd(
      { sessionKey: LEAD_KEY, row: { label: LEAD_LABEL } as SessionEndRow, runStartedAt: T0 },
      checkDeps,
    );
    expect(decision.tell.map((w) => w.taskId)).toEqual(["diagnostics:steady-block:2026-12-01"]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.sessionKey).toBe(LEAD_KEY);
    h.journal.db.close();
  });

  it("resolves diagnostics.reportOwner by label through real indexed sessions.db lookup (arc-abcdef012345:lead) and refuses halted, trashed or ambiguous owners (P3-2)", async () => {
    const dbPath = path.join(root, "sessions.db");
    const storeDir = path.join(root, "agents", "arc-manager", "sessions");
    const storePath = path.join(storeDir, "sessions.json");
    fs.mkdirSync(storeDir, { recursive: true });
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        [LEAD_KEY]: { sessionId: "lead-gen-2", label: LEAD_LABEL, updatedAt: T0 },
        "agent:arc-manager:subagent:other": { sessionId: "other-gen", label: "other-label", updatedAt: T0 },
      }),
      "utf8",
    );
    setSessionsDbPathForTests(dbPath);

    const realLabelMatches = findSessionEntriesByLabel([{ agentId: "arc-manager", storePath }], LEAD_LABEL);
    expect(realLabelMatches).toHaveLength(1);

    const h = makeHarness({
      reportOwner: LEAD_LABEL,
      sessionsByKey: new Map(),
      labelMatches: realLabelMatches,
    });
    const result = await notifySteadyBlockReport(
      { fileName: "steady-blocks-2026-12-01T03-26-34-512Z.txt", bytes: 512, blocks: 1, atMs: T0 },
      h.deps,
    );
    expect(result).toMatchObject({
      outcome: "owner-journaled",
      ownerSessionKey: LEAD_KEY,
      taskId: "diagnostics:steady-block:2026-12-01",
    });

    // Halted owner by session key is refused with owner-not-found and writes nothing.
    const haltedByKey = makeHarness({
      reportOwner: LEAD_KEY,
      sessionsByKey: new Map([[LEAD_KEY, { sessionId: "lead-gen-2", updatedAt: T0, haltedAt: T0 - 10_000 }]]),
    });
    const haltedKeyRes = await notifySteadyBlockReport(
      { fileName: "steady-blocks-2026-12-01T03-26-34-512Z.txt", bytes: 512, blocks: 1, atMs: T0 },
      haltedByKey.deps,
    );
    expect(haltedKeyRes).toMatchObject({ outcome: "owner-not-found" });
    expect((haltedByKey.journal.db.prepare("SELECT COUNT(*) AS n FROM journal_entries").get() as { n: number }).n).toBe(
      0,
    );
    haltedByKey.journal.db.close();

    // Halted owner by label is refused too.
    const haltedByLabel = makeHarness({
      reportOwner: LEAD_LABEL,
      sessionsByKey: new Map(),
      labelMatches: [
        {
          agentId: "arc-manager",
          sessionKey: LEAD_KEY,
          entry: { sessionId: "lead-gen-2", updatedAt: T0, haltedAt: T0 - 10_000 },
        },
      ],
    });
    const haltedLabelRes = await notifySteadyBlockReport(
      { fileName: "steady-blocks-2026-12-01T03-26-34-512Z.txt", bytes: 512, blocks: 1, atMs: T0 },
      haltedByLabel.deps,
    );
    expect(haltedLabelRes).toMatchObject({ outcome: "owner-not-found" });
    expect(
      (haltedByLabel.journal.db.prepare("SELECT COUNT(*) AS n FROM journal_entries").get() as { n: number }).n,
    ).toBe(0);
    haltedByLabel.journal.db.close();

    // Trashed / non-live label holder resolves to null.
    expect(
      resolveReportOwnerSessionKey(LEAD_LABEL, {} as PlayerOneConfig, {
        loadSessionByKey: (sessionKey) => ({ canonicalKey: sessionKey }),
        findSessionsByLabel: () => realLabelMatches,
        isOwnerLive: (key) => key !== LEAD_KEY,
      }),
    ).toBeNull();

    // Ambiguous label (two distinct live sessions) resolves to null.
    expect(
      resolveReportOwnerSessionKey(LEAD_LABEL, {} as PlayerOneConfig, {
        loadSessionByKey: (sessionKey) => ({ canonicalKey: sessionKey }),
        findSessionsByLabel: () => [
          { agentId: "arc-manager", sessionKey: LEAD_KEY, entry: { sessionId: "g1", updatedAt: T0 } },
          { agentId: "arc-manager", sessionKey: SUBSCRIBER_KEY, entry: { sessionId: "g2", updatedAt: T0 } },
        ],
        isOwnerLive: () => true,
      }),
    ).toBeNull();

    h.journal.db.close();
  });

  it("with neither subscriber nor diagnostics.reportOwner, writes no journal entry (log only, as today)", async () => {
    const h = makeHarness({ reportOwner: undefined });
    const result = await notifySteadyBlockReport(
      { fileName: "steady-blocks-2026-12-01T03-26-34-512Z.txt", bytes: 1024, blocks: 1, atMs: T0 },
      h.deps,
    );
    expect(result).toEqual({
      outcome: "log-only",
      fileName: "steady-blocks-2026-12-01T03-26-34-512Z.txt",
      bytes: 1024,
      blocks: 1,
    });
    const count = h.journal.db.prepare("SELECT COUNT(*) AS n FROM journal_entries").get() as { n: number };
    expect(count.n).toBe(0);
    h.journal.db.close();
  });

  it("treats a report wait older than 24 h as dead in S2's run-end check and skips waking it, falling back to reportOwner", async () => {
    const h = makeHarness({ reportOwner: LEAD_KEY, nowMs: T0 });
    const written = await appendJournalEntry(
      {
        sessionKey: SUBSCRIBER_KEY,
        idemKey: null,
        raw: {
          kind: "status",
          scale: "task",
          urgency: "routine",
          status: "waiting",
          taskId: "T-wait-report",
          headline: "Waiting for steady-block report",
          note: "Subscribed to next steady-block report.",
          waitsOn: { kind: "report", ref: "steady-block" },
        },
      },
      h.serviceDeps,
    );
    expect(written.ok).toBe(true);

    const delivered: DeliverSessionInputParams[] = [];
    const checkAt = async (nowMs: number) => {
      const checkDeps: OpenWaitCheckDeps = {
        now: () => nowMs,
        readOpenWaits: (sessionKey, ts) =>
          readOpenWaits(h.journal.db, { sessionKey, nowMs: ts, maxAgeMs: OPEN_WAIT_MAX_AGE_MS, limit: OPEN_WAIT_SCAN }),
        liveness: vi.fn(() => ({ alive: true }) as const),
        readMarks: (sessionKey, waits) => readOpenWaitMarks(h.journal.db, sessionKey, waits),
        markTold: async (sessionKey, entryIds, at) => {
          inWriteTransaction(h.journal.db, (db) => markOpenWaitsTold(db, { sessionKey, entryIds, at }));
        },
        markEscalated: async (sessionKey, entryIds, at) => {
          inWriteTransaction(h.journal.db, (db) => markOpenWaitsEscalated(db, { sessionKey, entryIds, at }));
        },
        pendingWork: async () => [],
        readRow: () => ({ label: LEAD_LABEL }) as SessionEndRow,
        deliver: async (params) => {
          delivered.push(params);
        },
      };
      return checkOpenWaitsAtRunEnd(
        {
          sessionKey: SUBSCRIBER_KEY,
          row: { label: "worker-1", spawnedBy: LEAD_KEY } as SessionEndRow,
          runStartedAt: T0,
        },
        checkDeps,
      );
    };

    // Just under 24 h: still alive, S2 stays silent.
    const before24h = await checkAt(T0 + REPORT_WAIT_MS - 1);
    expect(before24h.tell).toEqual([]);
    expect(delivered).toHaveLength(0);

    // At 24 h: treated as dead ("stale") by S2, and skipped by wakeWaiters so owner fallback triggers.
    const at24hMs = T0 + REPORT_WAIT_MS;
    const at24h = await checkAt(at24hMs);
    expect(at24h.tell.map((w) => w.taskId)).toEqual(["T-wait-report"]);
    expect(at24h.tell[0]?.liveness).toEqual({ alive: false, why: "stale" });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.input.text).toContain("has not come in a day");

    h.setNow(at24hMs);
    const notify = await notifySteadyBlockReport(
      { fileName: "steady-blocks-2026-12-02T03-26-34-512Z.txt", bytes: 900, blocks: 1, atMs: at24hMs },
      h.deps,
    );
    expect(h.delivered).toHaveLength(0);
    expect(notify).toMatchObject({
      outcome: "owner-journaled",
      ownerSessionKey: LEAD_KEY,
      taskId: "diagnostics:steady-block:2026-12-02",
    });
    h.journal.db.close();
  });

  it("validates diagnostics.reportOwner in the config schema", () => {
    expect(PlayerOneSchema.safeParse({ diagnostics: { reportOwner: LEAD_LABEL } }).success).toBe(true);
    expect(PlayerOneSchema.safeParse({ diagnostics: { reportOwner: LEAD_KEY } }).success).toBe(true);
    expect(PlayerOneSchema.safeParse({ diagnostics: { reportOwner: 42 } }).success).toBe(false);
  });

  it("stays bounded and indexed at mai scale (5,000 sessions and 5,000 journal entries)", async () => {
    // 1. 5,000 sessions in real SQLite sessions.db: label lookup resolves `arc-abcdef012345:lead` without scanning.
    const dbPath = path.join(root, "mai-scale-sessions.db");
    const storeDir = path.join(root, "agents", "arc-manager", "sessions");
    const storePath = path.join(storeDir, "sessions.json");
    fs.mkdirSync(storeDir, { recursive: true });
    const rows: Record<string, { sessionId: string; label: string; updatedAt: number }> = {
      [LEAD_KEY]: { sessionId: "lead-mai", label: LEAD_LABEL, updatedAt: T0 },
    };
    for (let i = 0; i < 4_999; i += 1) {
      rows[`agent:arc-manager:subagent:bulk-${i}`] = {
        sessionId: `gen-${i}`,
        label: `bulk-label-${i}`,
        updatedAt: T0 - i * 1_000,
      };
    }
    fs.writeFileSync(storePath, JSON.stringify(rows), "utf8");
    setSessionsDbPathForTests(dbPath);
    // Warm migration from JSON to SQLite, then time the steady-state indexed lookup.
    expect(findSessionEntriesByLabel([{ agentId: "arc-manager", storePath }], LEAD_LABEL)).toHaveLength(1);
    const tLabelStart = performance.now();
    const labelMatches = findSessionEntriesByLabel([{ agentId: "arc-manager", storePath }], LEAD_LABEL);
    const labelMs = performance.now() - tLabelStart;
    expect(labelMatches).toHaveLength(1);
    expect(labelMatches[0]?.sessionKey).toBe(LEAD_KEY);
    expect(labelMs).toBeLessThan(100);

    // 2. 5,000 journal rows in real SQLite journal.db: report wait query uses idx_journal_entries_wait.
    const h = makeHarness({ reportOwner: LEAD_LABEL, sessionsByKey: new Map(), labelMatches });
    const insert = h.journal.db.prepare(
      `INSERT INTO journal_entries
        (at, who, session_key, manager_key, root_key, status, task_id, note, role, kind, scale, urgency, project, runtime)
       VALUES (?, ?, ?, ?, ?, 'active', ?, 'bulk row', 'worker', 'status', 'task', 'routine', 'proj-build', 0)`,
    );
    h.journal.db.exec("BEGIN");
    for (let i = 0; i < 5_000; i += 1) {
      insert.run(T0 - i * 1_000, "worker", SUBSCRIBER_KEY, LEAD_KEY, ARC.main.sessionKey, `T-bulk-${i}`);
    }
    h.journal.db.exec("COMMIT");

    const plan = h.journal.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT id FROM journal_entries INDEXED BY idx_journal_entries_wait
         WHERE wait_kind = 'report' AND wait_ref = 'steady-block' ORDER BY id DESC LIMIT 100`,
      )
      .all() as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes("idx_journal_entries_wait"))).toBe(true);

    const tNotifyStart = performance.now();
    const notify = await notifySteadyBlockReport(
      { fileName: "steady-blocks-2026-12-01T03-26-34-512Z.txt", bytes: 1234, blocks: 1, atMs: T0 },
      h.deps,
    );
    const notifyMs = performance.now() - tNotifyStart;
    expect(notify).toMatchObject({ outcome: "owner-journaled", ownerSessionKey: LEAD_KEY });
    expect(notifyMs).toBeLessThan(200);
    h.journal.db.close();
  });
});
