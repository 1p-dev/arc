/**
 * Unit tests — runtime pending_asks CRUD + deadline semantics.
 *
 * Pure, in-process: spins up a temp SQLite DB via setDbPathForTests,
 * exercises createAsk / touchIdleDeadline / extendHardDeadline /
 * markCompleted / findDueTimeouts / listOpenAsksForMediator, and
 * verifies the invariants the Pattern A wiring depends on. No
 * runtime, no LLM, no SSH.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb, getOrchestrationDb as getDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import { applyTransition, createRun } from "../../runtime/src/flowdown/store/runs.js";
import type { FlowEvent } from "../../runtime/src/flowdown/runtime/types.js";
import {
  clearRetainedAskEventsOfEndedRuns,
  createAsk,
  extendHardDeadline,
  findDueTimeouts,
  getAskByCorrelationId,
  hasIdleTimer,
  listAsks,
  listOpenAsksForMediator,
  markAskOutcomeDelivered,
  markCancelled,
  markCompleted,
  markFailed,
  markTimedOut,
  retainAskEvent,
  setStatus,
  takeRetainedAskEvent,
  touchIdleDeadline,
} from "../../runtime/src/flowdown/runtime/pending-asks.js";

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "v4-pendingAsks-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
});

afterEach(() => {
  vi.useRealTimers();
  closeDb();
  setDbPathForTests(null);
  try { nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true }); } catch { /* best effort */ }
});

function newAsk(overrides: Partial<Parameters<typeof createAsk>[0]> = {}) {
  // `in`, not `??`: a test that passes `idleTimeoutMs: undefined` means "no
  // idle timer", not "the default".
  return createAsk({
    correlationId: overrides.correlationId,
    kind: overrides.kind ?? "human",
    ownerRunId: overrides.ownerRunId ?? "run_test_1",
    ownerStep: overrides.ownerStep ?? null,
    mediatorSessionKey: overrides.mediatorSessionKey ?? "agent:main:telegram:1234",
    target: overrides.target ?? { kind: "session", sessionKey: "agent:main:telegram:1234" },
    goal: overrides.goal ?? "Approve refund",
    schema: overrides.schema ?? { type: "object" },
    idleTimeoutMs: "idleTimeoutMs" in overrides ? overrides.idleTimeoutMs : 5 * 60_000,
    hardTimeoutMs: overrides.hardTimeoutMs ?? 24 * 3600_000,
    metadata: overrides.metadata ?? null,
  });
}

describe("runtime pendingAsks", () => {
  describe("createAsk", () => {
    it("inserts a row and returns the hydrated PendingAsk", () => {
      const ask = newAsk({ correlationId: "cor_test_1" });
      expect(ask.correlationId).toBe("cor_test_1");
      expect(ask.status).toBe("open");
      expect(ask.kind).toBe("human");
      expect(ask.ownerRunId).toBe("run_test_1");
      expect(ask.mediatorSessionKey).toBe("agent:main:telegram:1234");
      expect(ask.idleDeadline > ask.createdAt).toBe(true);
      expect(ask.hardDeadline > ask.idleDeadline).toBe(true);
    });

    it("auto-mints a correlationId if none supplied", () => {
      const ask = newAsk();
      expect(ask.correlationId).toMatch(/^cor_/);
      expect(ask.correlationId.length).toBeGreaterThan(8);
    });

    it("is idempotent on a duplicate correlationId", () => {
      const a = newAsk({ correlationId: "cor_dupe", goal: "First" });
      const b = newAsk({ correlationId: "cor_dupe", goal: "Second" });
      expect(b.goal).toBe("First"); // second call returns the existing row
      expect(listAsks({ ownerRunId: "run_test_1" })).toHaveLength(1);
    });

    it("round-trips metadata as JSON", () => {
      const ask = newAsk({
        correlationId: "cor_meta",
        metadata: { urgency: "critical", customerId: "cust_42" },
      });
      const fetched = getAskByCorrelationId("cor_meta");
      expect(fetched?.metadata).toEqual({ urgency: "critical", customerId: "cust_42" });
    });
  });

  describe("listAsks + listOpenAsksForMediator", () => {
    it("filters by ownerRunId", () => {
      newAsk({ correlationId: "cor_a", ownerRunId: "run_A" });
      newAsk({ correlationId: "cor_b", ownerRunId: "run_B" });
      const a = listAsks({ ownerRunId: "run_A" });
      expect(a.map((x) => x.correlationId)).toEqual(["cor_a"]);
    });

    it("filters by status", () => {
      newAsk({ correlationId: "cor_open" });
      const completed = newAsk({ correlationId: "cor_done" });
      markCompleted(completed.correlationId, { outcome: "approved" });
      const open = listAsks({ status: "open" });
      expect(open.map((x) => x.correlationId)).toEqual(["cor_open"]);
    });

    it("filters by mediatorSessionKey", () => {
      newAsk({ correlationId: "cor_a", mediatorSessionKey: "agent:main:tg:1" });
      newAsk({ correlationId: "cor_b", mediatorSessionKey: "agent:main:tg:2" });
      const onlyOne = listAsks({ mediatorSessionKey: "agent:main:tg:1" });
      expect(onlyOne.map((x) => x.correlationId)).toEqual(["cor_a"]);
    });

    it("listOpenAsksForMediator only returns non-terminal human asks for that session", () => {
      newAsk({ correlationId: "cor_a", mediatorSessionKey: "S1" });
      newAsk({ correlationId: "cor_b", mediatorSessionKey: "S1", kind: "agent" }); // wrong kind
      newAsk({ correlationId: "cor_c", mediatorSessionKey: "S2" }); // wrong session
      const done = newAsk({ correlationId: "cor_d", mediatorSessionKey: "S1" });
      markCompleted(done.correlationId, { outcome: "approved" });

      const open = listOpenAsksForMediator("S1");
      expect(open.map((x) => x.correlationId)).toEqual(["cor_a"]);
    });

    it("listOpenAsksForMediator returns [] for empty sessionKey", () => {
      newAsk({ correlationId: "cor_a", mediatorSessionKey: "S1" });
      expect(listOpenAsksForMediator("")).toEqual([]);
    });
  });

  describe("touchIdleDeadline", () => {
    it("advances idleDeadline forward in time", async () => {
      const ask = newAsk({ correlationId: "cor_t", idleTimeoutMs: 10_000 });
      await new Promise((r) => setTimeout(r, 25));
      const touched = touchIdleDeadline("cor_t")!;
      expect(touched.idleDeadline > ask.idleDeadline).toBe(true);
    });

    it("never exceeds hardDeadline", () => {
      const ask = newAsk({
        correlationId: "cor_cap",
        idleTimeoutMs: 10 * 24 * 3600_000, // 10 days
        hardTimeoutMs: 60_000, // 1 minute hard cap
      });
      const touched = touchIdleDeadline("cor_cap")!;
      expect(touched.idleDeadline <= ask.hardDeadline).toBe(true);
    });

    it("is a no-op on terminal asks", () => {
      newAsk({ correlationId: "cor_done" });
      markCompleted("cor_done", { outcome: "approved" });
      const before = getAskByCorrelationId("cor_done")!;
      const after = touchIdleDeadline("cor_done")!;
      // status remains 'completed', deadlines unchanged
      expect(after.status).toBe("completed");
      expect(after.idleDeadline).toBe(before.idleDeadline);
    });
  });

  describe("extendHardDeadline", () => {
    it("pushes hardDeadline by addMs and bumps extendedByMs", () => {
      const ask = newAsk({ correlationId: "cor_e", hardTimeoutMs: 60_000 });
      const result = extendHardDeadline("cor_e", 30_000);
      expect(result.ok).toBe(true);
      if (result.ok) {
        const delta = new Date(result.ask.hardDeadline).getTime() - new Date(ask.hardDeadline).getTime();
        expect(delta).toBe(30_000);
        expect(result.ask.extendedByMs).toBe(30_000);
      }
    });

    it("rejects negative or zero addMs", () => {
      newAsk({ correlationId: "cor_e" });
      expect(extendHardDeadline("cor_e", 0)).toMatchObject({ ok: false, reason: "addMs_must_be_positive" });
      expect(extendHardDeadline("cor_e", -1)).toMatchObject({ ok: false, reason: "addMs_must_be_positive" });
    });

    it("rejects per-call cap (>24h in one extend)", () => {
      newAsk({ correlationId: "cor_e" });
      const overflow = 25 * 3600_000;
      expect(extendHardDeadline("cor_e", overflow)).toMatchObject({ ok: false, reason: "addMs_over_per_call_cap" });
    });

    it("rejects cumulative cap (>7d total)", () => {
      newAsk({ correlationId: "cor_e" });
      // 7 sequential 24-hour extends pushes extendedByMs to 7d.
      for (let i = 0; i < 7; i++) {
        const ok = extendHardDeadline("cor_e", 24 * 3600_000);
        expect(ok.ok).toBe(true);
      }
      // 8th hits the total cap.
      expect(extendHardDeadline("cor_e", 1)).toMatchObject({ ok: false, reason: "addMs_over_total_cap" });
    });

    it("rejects unknown correlationIds", () => {
      expect(extendHardDeadline("cor_missing", 1000)).toMatchObject({ ok: false, reason: "ask_not_found" });
    });

    it("rejects terminal asks", () => {
      newAsk({ correlationId: "cor_done" });
      markCompleted("cor_done", { outcome: "x" });
      expect(extendHardDeadline("cor_done", 1000)).toMatchObject({ ok: false, reason: "ask_already_terminal" });
    });
  });

  describe("status transitions", () => {
    it("setStatus moves open → in_conversation but never reverses terminal", () => {
      const ask = newAsk({ correlationId: "cor_s" });
      expect(ask.status).toBe("open");
      setStatus("cor_s", "in_conversation");
      expect(getAskByCorrelationId("cor_s")?.status).toBe("in_conversation");
      markCompleted("cor_s", { outcome: "approved" });
      expect(getAskByCorrelationId("cor_s")?.status).toBe("completed");
      setStatus("cor_s", "open"); // should NOT downgrade
      expect(getAskByCorrelationId("cor_s")?.status).toBe("completed");
    });

    it("markCompleted persists resultPayload and is idempotent", () => {
      newAsk({ correlationId: "cor_c" });
      const a = markCompleted("cor_c", { outcome: "approved", amount: 25 })!;
      const b = markCompleted("cor_c", { outcome: "declined" })!;
      expect(a.resultPayload).toEqual({ outcome: "approved", amount: 25 });
      expect(b.resultPayload).toEqual({ outcome: "approved", amount: 25 });
      expect(b.status).toBe("completed");
    });

    it("markTimedOut sets failureReason to the reason string", () => {
      newAsk({ correlationId: "cor_t" });
      const a = markTimedOut("cor_t", "idle")!;
      expect(a.status).toBe("timed_out");
      expect(a.failureReason).toBe("idle");
    });

    it("markFailed echoes reason + detail", () => {
      newAsk({ correlationId: "cor_f" });
      const a = markFailed("cor_f", "validation_exhausted", { errors: ["bad shape"] })!;
      expect(a.status).toBe("failed");
      expect(a.failureReason).toBe("validation_exhausted");
      expect(a.resultPayload).toEqual({ reason: "validation_exhausted", detail: { errors: ["bad shape"] } });
    });

    it("markCancelled records the reason and stops further mutations", () => {
      newAsk({ correlationId: "cor_x" });
      const a = markCancelled("cor_x", "operator_cancelled")!;
      expect(a.status).toBe("cancelled");
      const b = markCompleted("cor_x", { outcome: "approved" });
      expect(b?.status).toBe("cancelled"); // unchanged
    });
  });

  describe("findDueTimeouts", () => {
    it("returns rows whose hardDeadline has elapsed", () => {
      // hardTimeoutMs of -1000 puts the deadline 1 second in the past.
      newAsk({ correlationId: "cor_due", idleTimeoutMs: 60_000, hardTimeoutMs: -1000 });
      const due = findDueTimeouts();
      expect(due).toHaveLength(1);
      expect(due[0].ask.correlationId).toBe("cor_due");
      expect(due[0].reason).toBe("hard_deadline");
    });

    it("returns rows whose idleDeadline has elapsed (when hard hasn't)", () => {
      vi.useFakeTimers();
      newAsk({ correlationId: "cor_idle", idleTimeoutMs: 1_000, hardTimeoutMs: 60_000 });
      expect(findDueTimeouts()).toEqual([]);
      vi.advanceTimersByTime(1_001);
      const due = findDueTimeouts();
      expect(due).toHaveLength(1);
      expect(due[0].reason).toBe("idle");
    });

    it("never returns terminal rows", () => {
      newAsk({ correlationId: "cor_done", hardTimeoutMs: -1000 });
      markCompleted("cor_done", { outcome: "approved" });
      expect(findDueTimeouts()).toEqual([]);
    });

    // #891: agent and flow asks carry idle 0, and the sweep read that as an
    // idle deadline at the creation time, so every one was reaped as "idle" at
    // the first 10 s tick whatever its hard timeout said.
    it("never returns an ask without an idle timer until its hard deadline", () => {
      vi.useFakeTimers();
      newAsk({ correlationId: "cor_agent", kind: "agent", idleTimeoutMs: 0, hardTimeoutMs: 60_000 });
      newAsk({ correlationId: "cor_flow", kind: "flow", idleTimeoutMs: undefined, hardTimeoutMs: 60_000 });
      for (let tick = 0; tick < 5; tick++) {
        vi.advanceTimersByTime(10_000);
        expect(findDueTimeouts()).toEqual([]);
      }
      vi.advanceTimersByTime(10_000);
      const due = findDueTimeouts();
      const byId = due.map((d) => [d.ask.correlationId, d.reason]).toSorted((a, b) => a[0].localeCompare(b[0]));
      expect(byId).toEqual([
        ["cor_agent", "hard_deadline"],
        ["cor_flow", "hard_deadline"],
      ]);
    });

    it("ignores the idle deadline of a row stored before the rule, idle 0 with the deadline at its creation", () => {
      newAsk({ correlationId: "cor_old", kind: "flow", idleTimeoutMs: 0, hardTimeoutMs: 60_000 });
      const createdAt = getAskByCorrelationId("cor_old")!.createdAt;
      getDb().prepare("UPDATE pending_asks SET idleDeadline = ? WHERE correlationId = ?").run(createdAt, "cor_old");
      expect(findDueTimeouts()).toEqual([]);
    });
  });

  describe("an ask without an idle timer", () => {
    it("is one whose idle timeout is absent, zero or negative", () => {
      expect(hasIdleTimer(1)).toBe(true);
      expect(hasIdleTimer(5 * 60_000)).toBe(true);
      for (const off of [0, -1000, undefined, null, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(hasIdleTimer(off)).toBe(false);
      }
    });

    it("is stored with idle 0 and its idle deadline at the hard deadline", () => {
      for (const [correlationId, idleTimeoutMs] of [["cor_zero", 0], ["cor_absent", undefined], ["cor_negative", -5]] as const) {
        const ask = newAsk({ correlationId, kind: "flow", idleTimeoutMs, hardTimeoutMs: 60_000 });
        expect(ask.idleTimeoutMs).toBe(0);
        expect(ask.idleDeadline).toBe(ask.hardDeadline);
      }
    });

    it("keeps its idle deadline on a touch, which still records the activity", () => {
      vi.useFakeTimers();
      const ask = newAsk({ correlationId: "cor_touch_off", idleTimeoutMs: 0, hardTimeoutMs: 60_000 });
      vi.advanceTimersByTime(5_000);
      const touched = touchIdleDeadline("cor_touch_off")!;
      expect(touched.idleDeadline).toBe(ask.idleDeadline);
      expect(touched.lastActivityAt > ask.lastActivityAt).toBe(true);
      expect(findDueTimeouts()).toEqual([]);
    });
  });

  // #891: an outcome that settles before the parent registers its wait is kept
  // on the row for that wait, once.
  describe("an outcome kept for a wait that does not exist yet", () => {
    function outcome(correlationId: string, id = "evt_1", type = "ask.completed"): FlowEvent {
      return { id, type, source: "internal:test", correlationId, payload: { ok: true }, when: new Date().toISOString() };
    }

    function liveRun(): string {
      return createRun({
        flowName: "parent",
        flowPath: "/tmp/parent.flow.md",
        inputs: {},
        triggeredBy: { kind: "manual", ref: "test" },
        agentId: "main",
        sessionId: `sess_${Math.random().toString(36).slice(2, 10)}`,
        workspaceId: "ws_test",
        projectId: DEFAULT_PROJECT_ID,
      }).id;
    }

    it("keeps only a settled ask's first event, and only for its owner, once", () => {
      newAsk({ correlationId: "cor_k", ownerRunId: "run_owner" });
      expect(retainAskEvent(outcome("cor_k"))).toBe(false); // still open
      markCompleted("cor_k", { ok: true });
      expect(retainAskEvent(outcome("cor_k", "evt_1"))).toBe(true);
      expect(retainAskEvent(outcome("cor_k", "evt_2"))).toBe(false); // first wins

      expect(takeRetainedAskEvent("cor_k", "run_stranger")).toBeNull();
      expect(takeRetainedAskEvent("cor_k", "run_owner")).toMatchObject({ id: "evt_1", correlationId: "cor_k" });
      expect(takeRetainedAskEvent("cor_k", "run_owner")).toBeNull();
    });

    it("keeps nothing once a wait has received the outcome", () => {
      newAsk({ correlationId: "cor_d", ownerRunId: "run_owner" });
      markTimedOut("cor_d", "hard_deadline");
      expect(retainAskEvent(outcome("cor_d", "evt_1", "ask.timeout"))).toBe(true);
      markAskOutcomeDelivered("cor_d");
      expect(takeRetainedAskEvent("cor_d", "run_owner")).toBeNull();
      expect(retainAskEvent(outcome("cor_d", "evt_2", "ask.timeout"))).toBe(false);
    });

    it("ignores events that are not an ask's", () => {
      expect(retainAskEvent(outcome("wait_timer_1", "evt_t", "timer.fired"))).toBe(false);
      expect(retainAskEvent({ ...outcome("x"), correlationId: undefined })).toBe(false);
    });

    it("drops kept outcomes whose parent run has ended or is gone, and keeps a live run's", async () => {
      const live = liveRun();
      const ended = liveRun();
      for (const [correlationId, ownerRunId] of [["cor_live", live], ["cor_ended", ended], ["cor_gone", "run_missing"]]) {
        newAsk({ correlationId, ownerRunId });
        markCompleted(correlationId, { ok: true });
        expect(retainAskEvent(outcome(correlationId))).toBe(true);
      }
      await applyTransition(ended, (current) => ({
        runAfter: { ...current, status: "completed", completedAt: new Date().toISOString() },
        events: [],
      }));

      expect(await clearRetainedAskEventsOfEndedRuns()).toBe(2);
      expect(takeRetainedAskEvent("cor_ended", ended)).toBeNull();
      expect(takeRetainedAskEvent("cor_gone", "run_missing")).toBeNull();
      expect(takeRetainedAskEvent("cor_live", live)).toMatchObject({ correlationId: "cor_live" });
    });
  });
});
