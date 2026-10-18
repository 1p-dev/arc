import { describe, expect, it } from "vitest";
import {
  PENDING_SCAN_DEFERRAL_NOTICE_INTERVAL_MS,
  PENDING_SCAN_DEFERRAL_NOTICE_SCANS,
  PendingScanDeferrals,
} from "./pending-scan.js";

/**
 * The operator is told about a Space whose pending-work check keeps missing its
 * deadline at most once a day (#13). The notice goes to the bell at urgency
 * normal, with no dedup there, and it fired once per run of ten deferrals while
 * any completed check started a new run: over a day of scans at 60 s, a Space
 * cycling ten deferrals and one completion (an agent filling and draining a
 * 25,000-file inbox) sent 131 notices.
 */

const MINUTE = 60_000;
const DAY_OF_SCANS = PENDING_SCAN_DEFERRAL_NOTICE_INTERVAL_MS / MINUTE;
const quiet = { warn: () => {}, info: () => {} };

/** Notices over `scans` scans a minute apart, where `completes(scan)` says which checks finish in time. */
function noticesOver(scans: number, completes: (scan: number) => boolean, slug = "inbox-memory"): number[] {
  const deferrals = new PendingScanDeferrals(quiet);
  const toldAt: number[] = [];
  for (let scan = 0; scan < scans; scan += 1) {
    const now = scan * MINUTE;
    if (completes(scan)) {
      deferrals.completed(slug);
    } else if (deferrals.defer(slug, 15_000, now).tellOperator) {
      toldAt.push(now);
    }
  }
  return toldAt;
}

describe("the pending-scan deferral notice", () => {
  it("is sent once a day to a Space cycling ten deferrals and one completed check", () => {
    const cycle = PENDING_SCAN_DEFERRAL_NOTICE_SCANS + 1;
    const toldAt = noticesOver(DAY_OF_SCANS * 2, (scan) => scan % cycle === cycle - 1);

    expect(toldAt).toHaveLength(2);
    expect((toldAt[1] ?? 0) - (toldAt[0] ?? 0)).toBeGreaterThanOrEqual(PENDING_SCAN_DEFERRAL_NOTICE_INTERVAL_MS);
  });

  it("is sent once a day to a Space hovering near its deadline", () => {
    // Nine scans in ten deferred, the tenth completing: runs of nine never reach the count.
    expect(noticesOver(DAY_OF_SCANS, (scan) => scan % 10 === 9)).toEqual([]);
    // Nineteen in twenty deferred: a run reaches the count every twenty minutes.
    expect(noticesOver(DAY_OF_SCANS, (scan) => scan % 20 === 19)).toHaveLength(1);
  });

  it("is sent at the tenth deferral in a row, and once for a run that lasts", () => {
    const toldAt = noticesOver(DAY_OF_SCANS - 1, () => false);

    expect(toldAt).toEqual([(PENDING_SCAN_DEFERRAL_NOTICE_SCANS - 1) * MINUTE]);
  });

  it("counts each Space on its own", () => {
    const deferrals = new PendingScanDeferrals(quiet);
    const told: string[] = [];
    for (let scan = 0; scan < PENDING_SCAN_DEFERRAL_NOTICE_SCANS; scan += 1) {
      for (const slug of ["first-memory", "second-memory"]) {
        if (deferrals.defer(slug, 15_000, scan * MINUTE).tellOperator) {
          told.push(slug);
        }
      }
    }

    expect(told).toEqual(["first-memory", "second-memory"]);
  });
});
