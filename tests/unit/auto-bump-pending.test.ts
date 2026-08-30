/**
 * The auto-bump / auto-continuation markers (chunk 19 pin, before the move).
 *
 * A worker that calls `tools_load` ends its turn with NO_REPLY so the platform
 * can re-fire with the freshly loaded tools attached. The announce flow reads
 * every run-end as a completion, so the parent saw a "task completed" whose
 * Result block was the tools_load JSON. These markers are the signal that
 * defers that announce.
 *
 * The two halves have deliberately DIFFERENT read semantics and neither was
 * pinned:
 *   - `hasAutoBumpPending` is CONSUME-ON-READ. `deliver()` resolves
 *     microseconds after the follow-up is queued, long before the model's
 *     NO_REPLY is processed and the announce check runs, so a
 *     `deliver().then(clear)` wiped the marker before it was ever read.
 *     Consuming it on the first read is what makes the ordering safe.
 *   - `peekAutoBumpPending` does NOT consume, because the silent-exit reminder
 *     fires from `subagent_ended` BEFORE the announce check and must not steal
 *     the marker the announce check needs.
 * Both carry a TTL so a follow-up that never fires cannot suppress for ever.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearAutoBumpPending,
  clearAutoContinuationPending,
  hasAutoBumpPending,
  markAutoBumpPending,
  markAutoContinuationPending,
  peekAutoBumpPending,
  peekAutoContinuationPending,
} from "../../plugin/src/tools/auto-bump-pending.js";

const SESSION = "agent:worker:job-1:task-a";
const OTHER = "agent:worker:job-1:task-b";

beforeEach(() => {
  vi.useRealTimers();
  for (const key of [SESSION, OTHER]) {
    clearAutoBumpPending(key);
    clearAutoContinuationPending(key, "any");
  }
});

describe("hasAutoBumpPending: consume-on-read", () => {
  it("answers once and then stops answering", () => {
    markAutoBumpPending(SESSION);
    expect(hasAutoBumpPending(SESSION)).toBe(true);
    // The follow-up's OWN run-end must announce normally.
    expect(hasAutoBumpPending(SESSION)).toBe(false);
  });

  it("is scoped to the session that scheduled the follow-up", () => {
    markAutoBumpPending(SESSION);
    expect(hasAutoBumpPending(OTHER)).toBe(false);
    expect(hasAutoBumpPending(SESSION)).toBe(true);
  });

  it("answers false for a session that never scheduled one", () => {
    expect(hasAutoBumpPending("agent:worker:never")).toBe(false);
  });

  it("expires after five minutes, and consumes the stale marker either way", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-30T00:00:00.000Z"));
    markAutoBumpPending(SESSION);

    vi.setSystemTime(new Date("2026-08-30T00:04:59.000Z"));
    expect(hasAutoBumpPending(SESSION)).toBe(true);

    markAutoBumpPending(SESSION);
    vi.setSystemTime(new Date("2026-08-30T00:10:00.000Z"));
    // Stale: the announce is NOT suppressed. Fail open, as everywhere here.
    expect(hasAutoBumpPending(SESSION)).toBe(false);
  });

  it("releases immediately on an explicit clear, without waiting out the TTL", () => {
    markAutoBumpPending(SESSION);
    clearAutoBumpPending(SESSION);
    expect(hasAutoBumpPending(SESSION)).toBe(false);
  });
});

describe("peekAutoBumpPending: the non-consuming read", () => {
  it("does not steal the marker the announce check still needs", () => {
    markAutoBumpPending(SESSION);
    expect(peekAutoBumpPending(SESSION)).toBe(true);
    expect(peekAutoBumpPending(SESSION)).toBe(true);
    // The control: the consuming reader still gets its one answer.
    expect(hasAutoBumpPending(SESSION)).toBe(true);
    expect(peekAutoBumpPending(SESSION)).toBe(false);
  });

  it("reports a stale marker as absent", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-30T00:00:00.000Z"));
    markAutoBumpPending(SESSION);
    vi.setSystemTime(new Date("2026-08-30T00:10:00.000Z"));
    expect(peekAutoBumpPending(SESSION)).toBe(false);
  });
});

describe("the auto-continuation marker", () => {
  it("records the continuation with a two-minute expiry", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-30T00:00:00.000Z"));
    const entry = markAutoContinuationPending(SESSION, "tools_load", "cont-1");

    expect(entry).toEqual({
      kind: "tools_load",
      continuationId: "cont-1",
      scheduledAt: Date.now(),
      expiresAt: Date.now() + 120_000,
    });
    expect(peekAutoContinuationPending(SESSION)).toEqual(entry);
  });

  it("peeks without consuming", () => {
    markAutoContinuationPending(SESSION, "tools_load", "cont-1");
    expect(peekAutoContinuationPending(SESSION)).not.toBeNull();
    expect(peekAutoContinuationPending(SESSION)).not.toBeNull();
  });

  it("drops a marker whose window has passed", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-30T00:00:00.000Z"));
    markAutoContinuationPending(SESSION, "tools_load", "cont-1");
    vi.setSystemTime(new Date("2026-08-30T00:01:59.000Z"));
    expect(peekAutoContinuationPending(SESSION)).not.toBeNull();
    vi.setSystemTime(new Date("2026-08-30T00:02:01.000Z"));
    expect(peekAutoContinuationPending(SESSION)).toBeNull();
  });

  it("clears only the continuation it was asked about", () => {
    markAutoContinuationPending(SESSION, "tools_load", "cont-1");
    // A late clear from a superseded continuation must not drop the live one.
    clearAutoContinuationPending(SESSION, "cont-0");
    expect(peekAutoContinuationPending(SESSION)?.continuationId).toBe("cont-1");
    clearAutoContinuationPending(SESSION, "cont-1");
    expect(peekAutoContinuationPending(SESSION)).toBeNull();
  });

  it("replaces the marker when a newer continuation is scheduled", () => {
    markAutoContinuationPending(SESSION, "tools_load", "cont-1");
    markAutoContinuationPending(SESSION, "tools_load", "cont-2");
    expect(peekAutoContinuationPending(SESSION)?.continuationId).toBe("cont-2");
  });

  it("answers null for a session with no continuation", () => {
    expect(peekAutoContinuationPending("agent:worker:never")).toBeNull();
  });
});
