import { describe, expect, it, vi } from "vitest";
import { JournalInput } from "../agents/tools/journal-tool.js";
import { wakeableLiveness } from "../gateway/open-wait-check.js";
import { wakeSessionEndWaiters, type WakeWaitersDeps } from "../gateway/wait-wakes.js";
import { JOURNAL_WAIT_KINDS, parseJournalWrite } from "./fields.js";
import { entry, memoryJournal } from "./journal.test-helpers.js";
import { readAgedSessionOrTaskWaits, readOpenSessionWaits } from "./open-waits.js";
import { checkWaitRef, resolveWaitRef, type WaitRefDeps } from "./wait-refs.js";
import { findOpenWaitSubscribers } from "./wait-subscribers.js";

const HOUR_MS = 60 * 60_000;

describe("wait_kind = review", () => {
  it("parses review waits and documents the exact tool description wording", () => {
    expect(JOURNAL_WAIT_KINDS).toContain("review");
    const parsed = parseJournalWrite(
      {
        kind: "status",
        scale: "task",
        urgency: "routine",
        status: "waiting",
        taskId: "T-review",
        note: "Waiting for code review.",
        waitsOn: { kind: "review", ref: "agent:reviewer:acp:1" },
      },
      { nowMs: Date.UTC(2026, 11, 28, 12, 0, 0) },
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.waitsOn).toEqual({ kind: "review", ref: "agent:reviewer:acp:1" });
    }
    const kindDesc = (JournalInput.properties.waitsOn as { properties: { kind: { description: string } } }).properties
      .kind.description;
    expect(kindDesc).toContain("review (the session checking your work)");
  });

  it("validates, canonicalizes, and checks liveness of review waits identically to session waits", () => {
    const deps: WaitRefDeps = {
      sessionRow: (key) =>
        key.toLowerCase() === "agent:reviewer:acp:1"
          ? { canonicalKey: "agent:reviewer:acp:1", sessionId: "sid-r1" }
          : undefined,
      trashed: () => false,
      taskStatus: () => null,
      otherTaskWriters: () => 0,
      endpoint: () => null,
      request: () => null,
      lockHolders: () => [],
    };
    expect(
      checkWaitRef(
        "agent:coder:acp:1",
        { kind: "review", ref: "agent:REVIEWER:acp:1" },
        { project: null, nowMs: 1 },
        deps,
      ),
    ).toEqual({ ok: true, ref: "agent:reviewer:acp:1" });
    expect(
      checkWaitRef(
        "agent:coder:acp:1",
        { kind: "review", ref: "agent:missing:acp:9" },
        { project: null, nowMs: 1 },
        deps,
      ),
    ).toMatchObject({ ok: false });
    expect(
      resolveWaitRef(
        "agent:coder:acp:1",
        { kind: "review", ref: "agent:reviewer:acp:1" },
        { project: null, nowMs: 1 },
        deps,
      ),
    ).toBe("open");

    // Once woken (wait-ended processed), wakeableLiveness marks the review wait stale just like session waits.
    const liveness = wakeableLiveness(
      "agent:coder:acp:1",
      {
        entryId: 42,
        at: 1_000,
        taskId: "T-review",
        project: null,
        status: "waiting",
        note: "Waiting for review",
        headline: null,
        waitsOn: { kind: "review", ref: "agent:reviewer:acp:1" },
      },
      2_000,
      { liveness: () => ({ alive: true }), outcomeOf: () => "processed" },
    );
    expect(liveness).toEqual({ alive: false, why: "woken" });
  });

  it("includes review waits in aged stale-wait scans, boot session-wait scans, and wakeSessionEndWaiters", async () => {
    const { db, store } = memoryJournal();
    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0);
    await store.append(
      entry({
        at: nowMs - 5 * HOUR_MS,
        sessionKey: "agent:coder:acp:1",
        taskId: "T-review-aged",
        status: "waiting",
        waitsOn: { kind: "review", ref: "agent:reviewer:acp:1" },
        note: "Waiting for review.",
      }),
    );

    const aged = readAgedSessionOrTaskWaits(db, {
      nowMs,
      minAgeMs: 4 * HOUR_MS,
      maxAgeMs: 7 * 24 * HOUR_MS,
      limit: 20,
    });
    expect(aged.map((w) => [w.taskId, w.waitsOn.kind])).toEqual([["T-review-aged", "review"]]);

    const boot = readOpenSessionWaits(db, { nowMs, maxAgeMs: 7 * 24 * HOUR_MS, limit: 20 });
    expect(boot.map((w) => w.ref)).toEqual(["agent:reviewer:acp:1"]);

    const deliver = vi.fn(async () => {});
    const wakeDeps: WakeWaitersDeps = {
      now: () => nowMs,
      canonicalSessionKey: (k) => k.trim().toLowerCase(),
      findSubscribers: (p) => findOpenWaitSubscribers(db, p),
      isSessionLive: () => true,
      deliver,
    };
    const woke = await wakeSessionEndWaiters({ sessionKey: "agent:REVIEWER:acp:1", outcome: "ended" }, wakeDeps);
    expect(woke).toEqual({ matched: 1, woken: 1 });
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});
