/**
 * Real-steering tests for lock-grant withdrawal and armed-steer guards (T-1210):
 *
 * Unlike `gateway.lock-grant.test.ts`, this file uses the real `steering.ts`,
 * `steering-armed.ts`, `steering-pending.ts`, `pi-embedded-runner/runs.ts`, and
 * `unsteerFromSession` against a real SQLite 1p.db (`locks` + `session_input_queue`).
 *
 * Covers:
 * 1. A grant steered onto pi's in-memory `steeringQueue`,
 *    then holder releases before pi drains -> `cancelSystemSessionInput` withdraws
 *    the unread grant from `steeringQueue` so it never reaches the model.
 * 2. `#20` preservation: non-lock system entries (and non-grant lock notices)
 *    steered onto `steeringQueue` are NOT withdrawn by `cancel()`.
 * 3. Armed -> promoted steer: an armed grant promoted onto `steeringQueue` via
 *    `sweepArmedSteers()` is tracked in `dispatchedDeliveries` and withdrawn if
 *    released before drain.
 * 4. Armed staleness: a grant whose claim ends/expires while still armed is
 *    dropped on `sweepArmedSteers()` without pushing and without stalling steers
 *    armed behind it (and fails closed if the check throws).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startGrantedClaim } from "../../locks/grant-start.js";
import { setLockServiceDepsForTests } from "../../locks/service-state.js";
import { claimLock, releaseLock } from "../../locks/service.js";
import { stopLockService } from "../../locks/sweeper.js";
import { readLockClaim } from "../../locks/validate.js";
import { getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { installStaleLockGrantDrainGuard } from "../pi-embedded-runner/run/drop-stale-lock-grants.js";
import { unsteerFromSession } from "../pi-embedded-runner/run/unsteer.js";
import {
  beginPendingSessionTurn,
  clearActiveEmbeddedRun,
  setActiveEmbeddedRun,
  type EmbeddedPiQueueHandle,
} from "../pi-embedded-runner/runs.js";
import { __testingArmedSteers, sweepArmedSteers } from "../steering-armed.js";
import { __testingPendingSteers, notifyMidTurnSteerDrained } from "../steering-pending.js";
import { steerIntoActiveRun } from "../steering.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { createSessionInputQueueStore } from "./store.js";

const mocks = vi.hoisted(() => ({
  loadSessionEntry: vi.fn((sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    entry: { sessionId: `sid:${sessionKey}` },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  })),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true })),
  appendInlineUserTurnRejectionSystemEntry: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: mocks.loadSessionEntry,
}));

vi.mock("../../gateway/system-entry.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../gateway/system-entry.js")>();
  return {
    ...original,
    appendSystemEntryInSessionLane: mocks.appendSystemEntryInSessionLane,
  };
});

vi.mock("../../gateway/inline-user-turn-limit.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../gateway/inline-user-turn-limit.js")>();
  return {
    ...original,
    appendInlineUserTurnRejectionSystemEntry: mocks.appendInlineUserTurnRejectionSystemEntry,
  };
});

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

const MIN = 60_000;
const START = Date.UTC(2026, 11, 13, 14, 37, 0);

let scratch = "";
let now = START;
let ids = 0;
let services: Array<ReturnType<typeof createGatewaySessionInputDeliveryService>> = [];
let activeRuns: Array<{ sessionId: string; handle: EmbeddedPiQueueHandle }> = [];
let releasePendingTurns: Array<() => void> = [];

function claim(over: Record<string, unknown> = {}) {
  const input = readLockClaim({ resource: "test-runner", reason: "runner check", ttl_minutes: 20, ...over });
  if ("error" in input) {
    throw new Error(input.error);
  }
  return input;
}

function holder(name: string) {
  return { sessionKey: `agent:main:${name}`, agentId: "main" };
}

/** Fake pi session with a real `steeringQueue.messages` array and real `unsteerFromSession`. */
function registerFakeEmbeddedRun(sessionKey: string, opts?: { outsideRunId?: string }) {
  const sessionId = `sid:${sessionKey}`;
  const messages: AgentMessage[] = [];
  const stateMessages: AgentMessage[] = [];
  const runAbortController = new AbortController();
  const steeringQueue = {
    messages,
    drain: () => messages.splice(0, messages.length),
  };
  const fakeSession = {
    agent: {
      steeringQueue,
      state: { messages: stateMessages },
      steer: (msg: AgentMessage) => {
        messages.push(msg);
      },
    },
  } as unknown as Pick<AgentSession, "agent">;

  const handle: EmbeddedPiQueueHandle = {
    ...(opts?.outsideRunId ? { runId: opts.outsideRunId } : {}),
    queueMessage: async () => {},
    steerCustom: (custom) => {
      const msg = {
        role: "custom" as const,
        customType: custom.customType,
        content: custom.content,
        display: custom.display ?? false,
        details: custom.details,
        timestamp: now,
      } as unknown as AgentMessage;
      messages.push(msg);
      return msg;
    },
    steerMessage: (msg) => {
      messages.push(msg);
      return msg;
    },
    unsteer: (refs) => unsteerFromSession(fakeSession, refs, runAbortController.signal),
    isStreaming: () => !runAbortController.signal.aborted,
    isCompacting: () => false,
    abort: () => runAbortController.abort(),
  };

  if (opts?.outsideRunId) {
    holdRunTurnOrigin(opts.outsideRunId, { origin: "contact", passedOn: false }, sessionKey);
  }
  setActiveEmbeddedRun(sessionId, handle, sessionKey, "main");
  activeRuns.push({ sessionId, handle });

  const drainAndNotify = () => {
    const drained = steeringQueue.drain();
    for (const msg of drained) {
      stateMessages.push(msg);
      notifyMidTurnSteerDrained(msg);
    }
    return drained;
  };

  return { sessionId, handle, fakeSession, messages, stateMessages, drainAndNotify };
}

type GatewayServiceParams = Parameters<typeof createGatewaySessionInputDeliveryService>[0];

function createService(overrides?: {
  runFromStoredAuthority?: GatewayServiceParams["runFromStoredAuthority"];
  waitForRun?: GatewayServiceParams["subagent"]["waitForRun"];
  isLockClaimHeld?: GatewayServiceParams["isLockClaimHeld"];
}) {
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const runFromStoredAuthority = vi.fn<GatewayServiceParams["runFromStoredAuthority"]>(
    overrides?.runFromStoredAuthority ?? (async () => ({ runId: "run-1" })),
  );
  const waitForRun = vi.fn<GatewayServiceParams["subagent"]["waitForRun"]>(
    overrides?.waitForRun ?? (async () => ({ status: "ok" as const })),
  );
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const service = createGatewaySessionInputDeliveryService({
    store,
    now: () => now,
    logger,
    subagent: { waitForRun },
    runFromStoredAuthority,
    isLockClaimHeld: overrides?.isLockClaimHeld,
  });
  services.push(service);
  return { service, store, runFromStoredAuthority, waitForRun, logger };
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-lock-withdraw-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  now = START;
  ids = 0;
  services = [];
  activeRuns = [];
  releasePendingTurns = [];
  __testingPendingSteers.reset();
  __testingArmedSteers.reset();
  resetRunTurnOriginsForTest();
  mocks.loadSessionEntry.mockClear();
});

afterEach(() => {
  for (const release of releasePendingTurns.splice(0)) {
    release();
  }
  for (const { sessionId, handle } of activeRuns.splice(0)) {
    clearActiveEmbeddedRun(sessionId, handle);
  }
  for (const service of services.splice(0)) {
    service.stop();
  }
  stopLockService();
  setLockServiceDepsForTests(null);
  __testingPendingSteers.reset();
  __testingArmedSteers.reset();
  resetRunTurnOriginsForTest();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("lock grant mid-turn withdrawal and armed promotion guards (T-1210)", () => {
  it("withdraws an unread steered lock grant from pi's steeringQueue when the holder releases", async () => {
    const { service, store, runFromStoredAuthority } = createService();
    service.start();
    const run = registerFakeEmbeddedRun("agent:main:b");

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: async (params) => await service.cancel(params),
    });

    // A holds test-runner, B waits while inside an active streaming turn.
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });

    // A releases -> B is granted claim-2 -> grant notice is steered onto B's
    // in-memory pi steeringQueue (unread until the next tool-call seam).
    await releaseLock("agent:main:a", "test-runner");
    await vi.waitFor(() => expect(run.messages).toHaveLength(1));
    expect(__testingPendingSteers.size()).toBe(1);

    // Before pi drains the steeringQueue, B executes lock(release) in its turn.
    await releaseLock("agent:main:b", "test-runner");
    await service.waitForIdle();

    // The unread grant notice was spliced off pi's steeringQueue and dropped.
    expect(run.messages).toHaveLength(0);
    expect(__testingPendingSteers.size()).toBe(0);
    expect(store.countQueued()).toBe(0);
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "dropped" });
    expect(runFromStoredAuthority).not.toHaveBeenCalled();

    // Draining pi's steeringQueue at the tool-call seam yields nothing.
    expect(run.drainAndNotify()).toHaveLength(0);
  });

  it("still delivers an unreleased lock grant steered onto pi's steeringQueue promptly", async () => {
    const { service, runFromStoredAuthority } = createService();
    service.start();
    const run = registerFakeEmbeddedRun("agent:main:b");

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: async (params) => await service.cancel(params),
    });

    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    await releaseLock("agent:main:a", "test-runner");

    await vi.waitFor(() => expect(run.messages).toHaveLength(1));
    const drained = run.drainAndNotify();
    await service.waitForIdle();

    expect(drained).toHaveLength(1);
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "processed" });
    expect(runFromStoredAuthority).not.toHaveBeenCalled();
  });

  it("preserves #20: non-lock system inputs and non-grant lock notices are NOT withdrawn once steered", async () => {
    const { service } = createService();
    service.start();
    const run = registerFakeEmbeddedRun("agent:main:b");

    await service.deliver({
      sessionKey: "agent:main:b",
      idempotencyKey: "timer-1",
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: "timer-callback",
        text: "Reminder fired.",
        origin: "operator",
      },
    });
    await service.deliver({
      sessionKey: "agent:main:b",
      idempotencyKey: "lock:claim-99:expired",
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: "lock",
        text: 'Your lock "test-runner" timed out.',
        data: { source: "lock", event: "expired", resource: "test-runner", claimId: "claim-99", kind: "exclusive" },
      },
    });
    await vi.waitFor(() => expect(run.messages).toHaveLength(2));

    // Attempting to cancel either non-grant system entry refuses withdrawal (`started`).
    expect(await service.cancel({ sessionKey: "agent:main:b", idempotencyKey: "timer-1" })).toMatchObject({
      cancelled: false,
      reason: "started",
    });
    expect(await service.cancel({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-99:expired" })).toMatchObject(
      {
        cancelled: false,
        reason: "started",
      },
    );
    expect(run.messages).toHaveLength(2);

    // Both still drain normally.
    run.drainAndNotify();
    await service.waitForIdle();
    expect(service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "timer-1" })).toMatchObject({
      status: "processed",
    });
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-99:expired" }),
    ).toMatchObject({ status: "processed" });
  });

  it("withdraws an armed lock grant that was promoted onto pi's steeringQueue before release", async () => {
    const { service, store, runFromStoredAuthority } = createService();
    service.start();

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: async (params) => await service.cancel(params),
    });

    // Session B has a pending turn starting (lane busy, no active run yet) so the
    // grant steer arms instead of pushing immediately.
    const releasePending = beginPendingSessionTurn("agent:main:b");
    releasePendingTurns.push(releasePending);

    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    await releaseLock("agent:main:a", "test-runner");

    // Wait until the grant is armed on steering-armed.ts.
    await vi.waitFor(() => expect(__testingArmedSteers.size()).toBe(1));

    // B's run starts and becomes steerable; sweep promotes the armed grant onto pi's queue.
    const run = registerFakeEmbeddedRun("agent:main:b");
    sweepArmedSteers(now);
    expect(__testingArmedSteers.size()).toBe(0);
    expect(run.messages).toHaveLength(1);

    // Before pi drains, B releases the lock -> cancel must see it as dispatched and withdraw it.
    await releaseLock("agent:main:b", "test-runner");
    await service.waitForIdle();

    expect(run.messages).toHaveLength(0);
    expect(__testingPendingSteers.size()).toBe(0);
    expect(store.countQueued()).toBe(0);
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "dropped" });
    expect(runFromStoredAuthority).not.toHaveBeenCalled();
  });

  it("drops a stale armed lock grant before pushing without stalling a steer armed behind it", async () => {
    const { service, runFromStoredAuthority } = createService();
    service.start();

    // Disable explicit cancel to test TTL expiry while armed before the sweeper runs.
    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: undefined,
    });

    const releasePending = beginPendingSessionTurn("agent:main:b");
    releasePendingTurns.push(releasePending);

    await claimLock(holder("a"), claim({ ttl_minutes: 5 }), { queue: false });
    await claimLock(holder("b"), claim({ ttl_minutes: 5 }), { queue: true });
    await releaseLock("agent:main:a", "test-runner");
    await vi.waitFor(() => expect(__testingArmedSteers.size()).toBe(1));

    // A second message arms behind the lock grant on the same session.
    await service.deliver({
      sessionKey: "agent:main:b",
      idempotencyKey: "follow-msg-1",
      steerMode: "interrupt",
      input: {
        kind: "user",
        text: "status update after grant",
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:lead", origin: "operator" },
      },
    });
    // Wait for the grant to be armed; note interrupt chain holds follow-msg-1 until
    // the grant settles or queues. Start B's time and advance past its 5-minute TTL before the run starts.
    expect(await startGrantedClaim("claim-2")).toBe(true);
    now += 6 * MIN;

    const run = registerFakeEmbeddedRun("agent:main:b");
    sweepArmedSteers(now);
    await vi.waitFor(() =>
      expect(
        service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
      ).toMatchObject({ status: "dropped" }),
    );
    // The follow-up message behind it is not stalled and reaches pi's steeringQueue.
    await vi.waitFor(() => expect(run.messages).toHaveLength(1));
    expect(JSON.stringify(run.messages[0])).toContain("status update after grant");
    expect(JSON.stringify(run.messages[0])).not.toContain("You now hold");

    run.drainAndNotify();
    await service.waitForIdle();
    expect(service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "follow-msg-1" })).toMatchObject({
      status: "processed",
    });
    expect(runFromStoredAuthority).not.toHaveBeenCalled();
  });

  it("fails closed if the claim check throws during an armed re-offer, then retries on recovery", async () => {
    let checkCount = 0;
    let throwOnSecond = true;
    const isLockClaimHeldMock = vi.fn((_claimId: string, _nowMs: number) => {
      checkCount += 1;
      if (throwOnSecond && checkCount >= 2) {
        throw new Error("sqlite busy");
      }
      return true;
    });
    const { service, runFromStoredAuthority, logger } = createService({
      isLockClaimHeld: isLockClaimHeldMock,
    });
    service.start();

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: undefined,
    });

    const releasePending = beginPendingSessionTurn("agent:main:b");
    releasePendingTurns.push(releasePending);

    await claimLock(holder("a"), claim({ ttl_minutes: 5 }), { queue: false });
    await claimLock(holder("b"), claim({ ttl_minutes: 5 }), { queue: true });
    await releaseLock("agent:main:a", "test-runner");
    await vi.waitFor(() => expect(__testingArmedSteers.size()).toBe(1));

    const run = registerFakeEmbeddedRun("agent:main:b");
    sweepArmedSteers(now);
    await service.waitForIdle();

    // Never pushed to pi and never started a turn while the check failed.
    expect(run.messages).toHaveLength(0);
    expect(runFromStoredAuthority).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("armed lock-grant check failed"));
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "queued" });

    // Once DB recovers and backoff elapses, the live grant drains cleanly.
    throwOnSecond = false;
    now += 2_000;
    await service.drainNow();
    await vi.waitFor(() => expect(run.messages).toHaveLength(1));
    run.drainAndNotify();
    await service.waitForIdle();
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "processed" });
  });

  it("drops a lock grant whose TTL expired on pi's steeringQueue at drain without stalling surrounding steers", async () => {
    const { service, store, runFromStoredAuthority } = createService();
    service.start();
    const run = registerFakeEmbeddedRun("agent:main:b");
    const removeDrainGuard = installStaleLockGrantDrainGuard(run.fakeSession.agent, { now: () => now });

    try {
      // Disable cancel to simulate TTL expiry before sweepDueLocks fires.
      setLockServiceDepsForTests({
        now: () => now,
        newId: () => `claim-${++ids}`,
        deliver: async (params) => service.deliver(params),
        cancel: undefined,
      });

      await claimLock(holder("a"), claim({ ttl_minutes: 5 }), { queue: false });
      await claimLock(holder("b"), claim({ ttl_minutes: 5 }), { queue: true });

      // Steer 1 (before), grant (middle), steer 2 (after) all land on pi's steeringQueue.
      await service.deliver({
        sessionKey: "agent:main:b",
        idempotencyKey: "before-grant",
        steerMode: "interrupt",
        input: {
          kind: "user",
          text: "first steer",
          inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:lead", origin: "operator" },
        },
      });
      await vi.waitFor(() => expect(run.messages).toHaveLength(1));

      await releaseLock("agent:main:a", "test-runner");
      await vi.waitFor(() => expect(run.messages).toHaveLength(2));

      await service.deliver({
        sessionKey: "agent:main:b",
        idempotencyKey: "after-grant",
        steerMode: "interrupt",
        input: {
          kind: "user",
          text: "second steer",
          inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:lead", origin: "operator" },
        },
      });
      await vi.waitFor(() => expect(run.messages).toHaveLength(3));

      // Start B's time and advance past its 5-minute TTL before pi drains the steeringQueue.
      expect(await startGrantedClaim("claim-2")).toBe(true);
      now += 6 * MIN;
      const drained = run.drainAndNotify();
      await service.waitForIdle();

      // Exact order preserved for surrounding steers; stale grant dropped and settled.
      expect(drained).toHaveLength(2);
      expect(JSON.stringify(drained[0])).toContain("first steer");
      expect(JSON.stringify(drained[1])).toContain("second steer");
      expect(
        service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
      ).toMatchObject({ status: "dropped" });
      expect(service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "before-grant" })).toMatchObject({
        status: "processed",
      });
      expect(service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "after-grant" })).toMatchObject({
        status: "processed",
      });
      expect(__testingPendingSteers.size()).toBe(0);
      expect(store.countQueued()).toBe(0);
      expect(runFromStoredAuthority).not.toHaveBeenCalled();
    } finally {
      removeDrainGuard();
    }
  });

  it("never evicts or drops a held lock grant when a capped steer arrives behind it (pending and armed)", async () => {
    const { service, runFromStoredAuthority } = createService();
    service.start();

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: async (params) => await service.cancel(params),
    });

    // 1. Pending steer on pi's steeringQueue: capped outside channel steer with
    //    cap=1, dropPolicy="old" must NOT evict the held lock grant.
    const run = registerFakeEmbeddedRun("agent:main:b", { outsideRunId: "outside-run-b" });
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    await releaseLock("agent:main:a", "test-runner");
    await vi.waitFor(() => expect(run.messages).toHaveLength(1));

    const cappedDrained = vi.fn();
    const acceptedPending = steerIntoActiveRun(run.sessionId, "capped channel chatter", {
      steerId: "capped-pending-1",
      sessionKey: "agent:main:b",
      inputProvenance: { kind: "external_user", origin: "contact" },
      onDrained: cappedDrained,
      queuePolicy: { cap: 1, dropPolicy: "old", exemptFromCap: false },
    });
    expect(acceptedPending).toBe(true);
    expect(run.messages).toHaveLength(2);
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "processing" });

    const drainedPending = run.drainAndNotify();
    await service.waitForIdle();
    expect(drainedPending).toHaveLength(2);
    expect(JSON.stringify(drainedPending[0])).toContain("You now hold");
    expect(JSON.stringify(drainedPending[1])).toContain("capped channel chatter");
    expect(cappedDrained).toHaveBeenCalledTimes(1);
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "processed" });

    // 2. Armed steer waiting for the next run: capped outside armed steer with
    //    cap=1, dropPolicy="summarize" must NOT evict the held lock grant either.
    const releasePending = beginPendingSessionTurn("agent:main:c");
    releasePendingTurns.push(releasePending);
    await claimLock(holder("c"), claim(), { queue: true });
    await releaseLock("agent:main:b", "test-runner");
    await vi.waitFor(() => expect(__testingArmedSteers.size()).toBe(1));

    const cappedArmedDrained = vi.fn();
    const acceptedArmed = steerIntoActiveRun("sid:agent:main:c", "capped armed chatter", {
      steerId: "capped-armed-1",
      sessionKey: "agent:main:c",
      inputProvenance: { kind: "external_user", origin: "contact" },
      onDrained: cappedArmedDrained,
      nextRun: { sessionKey: "agent:main:c" },
      queuePolicy: { cap: 1, dropPolicy: "summarize", summaryLine: "capped armed chatter", exemptFromCap: false },
    });
    expect(acceptedArmed).toBe(true);
    expect(__testingArmedSteers.size()).toBe(2);
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:c", idempotencyKey: "lock:claim-3:granted" }),
    ).toMatchObject({ status: "processing" });

    const runC = registerFakeEmbeddedRun("agent:main:c", { outsideRunId: "outside-run-c" });
    sweepArmedSteers(now);
    expect(__testingArmedSteers.size()).toBe(0);
    expect(runC.messages).toHaveLength(2);

    const drainedArmed = runC.drainAndNotify();
    await service.waitForIdle();
    expect(drainedArmed).toHaveLength(2);
    expect(JSON.stringify(drainedArmed[0])).toContain("You now hold");
    expect(JSON.stringify(drainedArmed[1])).toContain("capped armed chatter");
    expect(cappedArmedDrained).toHaveBeenCalledTimes(1);
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:c", idempotencyKey: "lock:claim-3:granted" }),
    ).toMatchObject({ status: "processed" });
    expect(runFromStoredAuthority).not.toHaveBeenCalled();
  });

  it("disarms an armed lock grant synchronously in cancel() before a same-tick sweep can promote it", async () => {
    const { service, store, runFromStoredAuthority } = createService();
    service.start();

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: async (params) => await service.cancel(params),
    });

    const releasePending = beginPendingSessionTurn("agent:main:b");
    releasePendingTurns.push(releasePending);
    await claimLock(holder("a"), claim(), { queue: false });
    await claimLock(holder("b"), claim(), { queue: true });
    await releaseLock("agent:main:a", "test-runner");
    await vi.waitFor(() => expect(__testingArmedSteers.size()).toBe(1));

    // Cancel directly while the claim is still held in SQLite so shouldDrop()
    // cannot mask a missing synchronous disarm: in the same synchronous tick
    // (before the abort microtask continuation runs), opening a run and running
    // sweepArmedSteers() must not promote the cancelled grant.
    const cancelPromise = service.cancel({
      sessionKey: "agent:main:b",
      idempotencyKey: "lock:claim-2:granted",
    });
    expect(__testingArmedSteers.size()).toBe(0);

    const run = registerFakeEmbeddedRun("agent:main:b");
    sweepArmedSteers(now);
    expect(run.messages).toHaveLength(0);

    expect(await cancelPromise).toMatchObject({ cancelled: true });
    await service.waitForIdle();
    expect(run.messages).toHaveLength(0);
    expect(
      service.deliveryStatus({ sessionKey: "agent:main:b", idempotencyKey: "lock:claim-2:granted" }),
    ).toMatchObject({ status: "dropped" });
    expect(store.countQueued()).toBe(0);
    expect(runFromStoredAuthority).not.toHaveBeenCalled();
  });
});
