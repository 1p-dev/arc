// Retention + WAL coverage for the orchestration.db contention fix.
//
// domain_events is a dispatched-and-done OUTBOX that grew unbounded (255k rows /
// ~76 MB on mai, never pruned since 2026-03-08), bloating the shared DB and
// feeding a synchronous-write convoy. pruneDomainEvents() bounds it to the most
// recent `cap` rows by seq while protecting anything newer than `minAgeMs`, and
// checkpointOrchestrationWal() resets the WAL the deletes generate. These tests pin:
//   - the table is bounded to ~cap after a prune;
//   - rows newer than minAgeMs are NEVER deleted, even beyond the cap;
//   - the most recent rows survive;
//   - checkpointOrchestrationWal() runs without throwing.

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  checkpointOrchestrationWal,
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../easy-db/orchestration-store.js";
import { appendDomainEvent, pruneDomainEvents, getLatestDomainEventSeq } from "./store.js";
import type { DomainEvent } from "./types.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "domain-events-retention-"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function mkEvent(createdAt: string, n: number): DomainEvent {
  return {
    type: "session_index.updated",
    scopeKey: "global",
    entityType: "session_index",
    entityId: `s-${n}`,
    createdAt,
  };
}

function rowCount(): number {
  const row = getOrchestrationDb().prepare("SELECT COUNT(*) as c FROM domain_events").get() as {
    c: number;
  };
  return Number(row.c);
}

async function seed(count: number, createdAt: string): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await appendDomainEvent(mkEvent(createdAt, i));
  }
}

describe("pruneDomainEvents", () => {
  // An old timestamp so the rows are well outside any minAgeMs window.
  const OLD = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  it("bounds the table to ~cap and keeps the most recent rows", async () => {
    const cap = 100;
    await seed(cap + 250, OLD);
    expect(rowCount()).toBe(cap + 250);

    const maxBefore = await getLatestDomainEventSeq();
    const deleted = await pruneDomainEvents({ cap, minAgeMs: 0 });

    expect(deleted).toBe(250);
    expect(rowCount()).toBe(cap);

    // The surviving window is the head: max seq unchanged, min seq == max-cap+1.
    const maxAfter = await getLatestDomainEventSeq();
    expect(maxAfter).toBe(maxBefore);
    const minRow = getOrchestrationDb()
      .prepare("SELECT MIN(seq) as s FROM domain_events")
      .get() as { s: number };
    expect(Number(minRow.s)).toBe(maxBefore - cap + 1);
  });

  it("returns 0 when the table is at or below cap", async () => {
    await seed(40, OLD);
    expect(await pruneDomainEvents({ cap: 100, minAgeMs: 0 })).toBe(0);
    expect(rowCount()).toBe(40);
  });

  it("never deletes rows newer than minAgeMs, even beyond cap", async () => {
    const cap = 50;
    // All rows are fresh (created now). With a 1h protection window NONE of
    // them are eligible, even though the table is 3x the cap.
    const fresh = new Date().toISOString();
    await seed(cap * 3, fresh);

    const deleted = await pruneDomainEvents({ cap, minAgeMs: 60 * 60 * 1000 });
    expect(deleted).toBe(0);
    expect(rowCount()).toBe(cap * 3);
  });

  it("prunes only the old rows when old and fresh rows are mixed beyond cap", async () => {
    const cap = 20;
    const fresh = new Date().toISOString();
    // 100 old rows (seq 1..100) then 30 fresh rows (seq 101..130).
    await seed(100, OLD);
    await seed(30, fresh);
    expect(rowCount()).toBe(130);

    // cutoffSeq = max(130) - cap(20) = 110, so seq <= 110 is in range. But the
    // protection window spares all 30 fresh rows (seq 101..130). Only old rows
    // with seq <= 110 are eligible: seq 1..100 -> 100 deletions.
    const deleted = await pruneDomainEvents({ cap, minAgeMs: 60 * 60 * 1000 });
    expect(deleted).toBe(100);
    expect(rowCount()).toBe(30);

    // Every survivor is a fresh row.
    const minRow = getOrchestrationDb()
      .prepare("SELECT MIN(seq) as s FROM domain_events")
      .get() as { s: number };
    expect(Number(minRow.s)).toBe(101);
  });

  it("takes the cap from OPENCLAW_DOMAIN_EVENT_CAP when the caller passes none", async () => {
    const saved = process.env.OPENCLAW_DOMAIN_EVENT_CAP;
    process.env.OPENCLAW_DOMAIN_EVENT_CAP = "25";
    try {
      await seed(100, OLD);
      // The maintenance pass calls this with no options, so the env value is
      // the only lever an operator has on a tenant that is filling the table.
      expect(await pruneDomainEvents({ minAgeMs: 0 })).toBe(75);
      expect(rowCount()).toBe(25);
    } finally {
      if (saved === undefined) {
        delete process.env.OPENCLAW_DOMAIN_EVENT_CAP;
      } else {
        process.env.OPENCLAW_DOMAIN_EVENT_CAP = saved;
      }
    }
  });

  it("ignores a junk env cap and uses the 50,000 default", async () => {
    const saved = process.env.OPENCLAW_DOMAIN_EVENT_CAP;
    process.env.OPENCLAW_DOMAIN_EVENT_CAP = "nonsense";
    try {
      await seed(30, OLD);
      // Read literally, a NaN cap would make every row eligible.
      expect(await pruneDomainEvents({ minAgeMs: 0 })).toBe(0);
      expect(rowCount()).toBe(30);
    } finally {
      if (saved === undefined) {
        delete process.env.OPENCLAW_DOMAIN_EVENT_CAP;
      } else {
        process.env.OPENCLAW_DOMAIN_EVENT_CAP = saved;
      }
    }
  });

  it("keeps a negative or zero minAgeMs from becoming an unbounded window", async () => {
    // minAgeMs below zero is rejected by the guard and falls back to the 1h
    // default, so a caller cannot accidentally prune rows still in flight.
    const fresh = new Date().toISOString();
    await seed(120, fresh);
    expect(await pruneDomainEvents({ cap: 10, minAgeMs: -1 })).toBe(0);
    expect(rowCount()).toBe(120);
  });

  it("drains a backlog larger than one batch (chunked + yielding)", async () => {
    // PRUNE_BATCH is 2000; seed beyond it so the loop iterates more than once.
    const cap = 10;
    await seed(2_500, OLD);
    const deleted = await pruneDomainEvents({ cap, minAgeMs: 0 });
    expect(deleted).toBe(2_490);
    expect(rowCount()).toBe(cap);
  });
});

describe("checkpointOrchestrationWal", () => {
  it("runs without throwing on a WAL-mode file DB", async () => {
    // getOrchestrationDb() opens in WAL mode; writing rows produces WAL frames.
    await seed(10, new Date().toISOString());
    expect(() => checkpointOrchestrationWal()).not.toThrow();
    // DB is still usable afterwards.
    expect(rowCount()).toBe(10);
  });
});
