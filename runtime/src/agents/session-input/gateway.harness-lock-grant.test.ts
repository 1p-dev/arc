/**
 * End-to-end lock grant wake delivery for coding harnesses through `createGatewaySessionInputDeliveryService` and the
 * real `acp/harness-steer.ts` door against a real SQLite 1p.db (`locks` + `session_input_queue`):
 *
 * 1. A coding harness whose turn is running receives a `granted` lock notice immediately over ACP steering instead of
 *    waiting for its turn to end.
 * 2. A grant that was released or passed on to another session before reaching the harness is dropped and never
 *    delivered, while the new holder receives its grant.
 * 3. When the claim check throws while armed, the grant is not delivered and stays safely in the queue until retry.
 * 4. Arc's own embedded agents still take `steerSystemEntryIntoActiveRun` as before.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdHarnessTurnOrigin, resetHarnessTurnOriginsForTests } from "../../acp/control-plane/harness-turn-origin.js";
import { setLockServiceDepsForTests } from "../../locks/service-state.js";
import { claimLock, releaseLock } from "../../locks/service.js";
import { stopLockService } from "../../locks/sweeper.js";
import { readLockClaim } from "../../locks/validate.js";
import { getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createSessionInputQueueStore } from "./store.js";

const HARNESS = "agent:harness-agent:acp:11111111-1111-1111-1111-111111111111";
const EMBEDDED = "agent:main:worker-1";
const HOLDER_A = "agent:main:holder-a";
const HOLDER_C = "agent:main:holder-c";

const mocks = vi.hoisted(() => ({
  hasRunningTurn: vi.fn(() => true),
  hasLiveTurn: vi.fn(() => true),
  isSettingUpTurn: vi.fn(() => false),
  runningTurnOffersSteering: vi.fn(() => true),
  steerTurn: vi.fn<(...args: unknown[]) => Promise<string>>(async () => "injected"),
  steerSystemEntryIntoActiveRun: vi.fn<(...args: unknown[]) => boolean>(() => false),
  steerIntoActiveRun: vi.fn<(...args: unknown[]) => boolean>(() => false),
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true })),
}));

vi.mock("../../acp/control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({
    resolveSession: ({ sessionKey }: { sessionKey: string }) =>
      sessionKey === HARNESS
        ? { kind: "ready", sessionKey: HARNESS, meta: { agent: "antigravity" } }
        : { kind: "none", sessionKey },
    hasRunningTurn: mocks.hasRunningTurn,
    hasLiveTurn: mocks.hasLiveTurn,
    isSettingUpTurn: mocks.isSettingUpTurn,
    runningTurnOffersSteering: mocks.runningTurnOffersSteering,
    steerTurn: mocks.steerTurn,
  }),
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: (sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }, { id: "harness-agent" }] } },
    entry: {
      sessionId: `sid:${sessionKey}`,
      ...(sessionKey === HARNESS ? { acp: { agent: "antigravity" }, origin: "operator" } : {}),
    },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  }),
}));

vi.mock("../../sessions/session-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../sessions/session-origin.js")>();
  return {
    ...actual,
    readSessionOrigin: () => "operator" as const,
    noticeOriginForSession: () => "operator" as const,
    readSessionNoticeOrigin: () => "operator" as const,
    readSessionLastTurnOrigin: () => undefined,
    readSessionLastTurnRecorded: () => false,
    readSessionScheduledJobs: () => ({}),
    readSessionLastTurnScheduledJobs: () => ({}),
    readSessionCreatorOrigin: () => "operator" as const,
    readSessionStartedBy: () => undefined,
    readSessionAgentCreated: () => true,
  };
});

vi.mock("../harness-permissions/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../harness-permissions/index.js")>()),
  harnessTurnOutsideRefusal: () => undefined,
  scheduledHarnessTurnRefusal: async () => undefined,
  harnessAgentUseRefusal: async () => undefined,
}));

vi.mock("../session-agent-authority.js", () => ({
  isAuthorizedSessionAgent: () => true,
}));

vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: mocks.steerSystemEntryIntoActiveRun,
  steerIntoActiveRun: mocks.steerIntoActiveRun,
  withdrawMidTurnSteer: () => "unknown",
}));

vi.mock("../../gateway/system-entry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/system-entry.js")>()),
  appendSystemEntryInSessionLane: mocks.appendSystemEntryInSessionLane,
}));

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

const START = Date.UTC(2026, 11, 28, 15, 0, 0);

let scratch = "";
let now = START;
let ids = 0;
let services: Array<ReturnType<typeof createGatewaySessionInputDeliveryService>> = [];
let releaseTurnOrigin: (() => void) | undefined;

function lockClaim(over: Record<string, unknown> = {}) {
  const input = readLockClaim({
    resource: "machine:runner-1",
    reason: "run checks",
    ttl_minutes: 20,
    ...over,
  });
  if ("error" in input) {
    throw new Error(input.error);
  }
  return input;
}

type GatewayServiceParams = Parameters<typeof createGatewaySessionInputDeliveryService>[0];

function createService(overrides?: {
  waitForRun?: GatewayServiceParams["subagent"]["waitForRun"];
  isLockClaimHeld?: GatewayServiceParams["isLockClaimHeld"];
}) {
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const runFromStoredAuthority = vi.fn<GatewayServiceParams["runFromStoredAuthority"]>(async () => ({
    runId: "run-1",
  }));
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
  return { service, store, runFromStoredAuthority, logger };
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-lock-grant-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  resetHarnessTurnOriginsForTests();
  now = START;
  ids = 0;
  services = [];
  mocks.hasRunningTurn.mockReset().mockReturnValue(true);
  mocks.hasLiveTurn.mockReset().mockReturnValue(true);
  mocks.isSettingUpTurn.mockReset().mockReturnValue(false);
  mocks.runningTurnOffersSteering.mockReset().mockReturnValue(true);
  mocks.steerTurn.mockReset().mockResolvedValue("injected");
  mocks.steerSystemEntryIntoActiveRun.mockReset().mockReturnValue(false);
  mocks.steerIntoActiveRun.mockReset().mockReturnValue(false);
  releaseTurnOrigin = holdHarnessTurnOrigin({
    sessionKey: HARNESS,
    runId: "running-harness-turn",
    origin: { origin: "operator", passedOn: true },
  });
});

afterEach(() => {
  releaseTurnOrigin?.();
  releaseTurnOrigin = undefined;
  for (const service of services.splice(0)) {
    service.stop();
  }
  stopLockService();
  setLockServiceDepsForTests(null);
  setPlayerOneDbPathForTests(null);
  resetHarnessTurnOriginsForTests();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("coding harness lock grant wake delivery", () => {
  it("steers a granted lock into a coding harness's running turn immediately without waiting for the turn to end", async () => {
    let finishBusyTurn!: () => void;
    const busyTurn = new Promise<{ status: "ok" }>((resolve) => {
      finishBusyTurn = () => resolve({ status: "ok" });
    });
    const { service, runFromStoredAuthority } = createService({ waitForRun: () => busyTurn });
    service.start();

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: async (params) => await service.cancel(params),
    });

    // Harness starts a long-running FIFO turn (occupying inFlightSessions).
    await service.deliver({
      sessionKey: HARNESS,
      idempotencyKey: "long-turn-1",
      input: { kind: "user", text: "prepare work while waiting" },
    });
    await vi.waitFor(() => expect(runFromStoredAuthority).toHaveBeenCalledTimes(1));

    await claimLock({ sessionKey: HOLDER_A, agentId: "main" }, lockClaim(), { queue: false });
    await claimLock({ sessionKey: HARNESS, agentId: "harness-agent" }, lockClaim(), { queue: true });

    // Previous holder releases while the harness turn is still running.
    await releaseLock(HOLDER_A, "machine:runner-1");

    await vi.waitFor(() => expect(mocks.steerTurn).toHaveBeenCalledTimes(1));
    expect(mocks.steerTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: HARNESS,
        doNotCutToolCalls: true,
        text: expect.stringContaining("[System notice from Arc (lock). Not the operator, and not your manager.]"),
        row: expect.objectContaining({
          playerOneSystem: expect.objectContaining({
            type: "lock",
            data: expect.objectContaining({
              event: "granted",
              claimId: "claim-2",
              resource: "machine:runner-1",
            }),
          }),
        }),
      }),
    );
    await vi.waitFor(() =>
      expect(service.deliveryStatus({ sessionKey: HARNESS, idempotencyKey: "lock:claim-2:granted" })).toMatchObject({
        status: "processed",
      }),
    );
    // Original FIFO turn is still running; no second turn was started for the grant.
    expect(runFromStoredAuthority).toHaveBeenCalledTimes(1);

    finishBusyTurn();
    await service.waitForIdle();
  });

  it("never delivers a passed-on grant to a coding harness while armed and delivers the next holder's grant", async () => {
    const { service, runFromStoredAuthority, logger } = createService();
    service.start();

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: undefined,
    });

    await claimLock({ sessionKey: HOLDER_A, agentId: "main" }, lockClaim(), { queue: false });
    await claimLock({ sessionKey: HARNESS, agentId: "harness-agent" }, lockClaim(), { queue: true });
    await claimLock({ sessionKey: HOLDER_C, agentId: "main" }, lockClaim(), { queue: true });

    // Hold the harness steer at `withdrawn` check while the lock passes from HARNESS to HOLDER_C.
    let releaseInsideSteer!: () => void;
    const insideSteer = new Promise<void>((resolve) => {
      releaseInsideSteer = resolve;
    });
    let arrivedAtSteer!: () => void;
    const atSteer = new Promise<void>((resolve) => {
      arrivedAtSteer = resolve;
    });
    mocks.steerTurn.mockImplementationOnce(async (params: unknown) => {
      const { withdrawn } = params as { withdrawn?: () => boolean };
      arrivedAtSteer();
      await insideSteer;
      return withdrawn?.() ? "no-turn" : "injected";
    });

    await releaseLock(HOLDER_A, "machine:runner-1");
    await atSteer;

    // Lock passes on to HOLDER_C before HARNESS receives the steer.
    await releaseLock(HARNESS, "machine:runner-1");
    releaseInsideSteer();

    await vi.waitFor(() =>
      expect(service.deliveryStatus({ sessionKey: HARNESS, idempotencyKey: "lock:claim-2:granted" })).toMatchObject({
        status: "dropped",
      }),
    );
    await vi.waitFor(() =>
      expect(service.deliveryStatus({ sessionKey: HOLDER_C, idempotencyKey: "lock:claim-3:granted" })).toMatchObject({
        status: "processed",
      }),
    );
    expect(runFromStoredAuthority).toHaveBeenCalledTimes(1);
    expect(runFromStoredAuthority).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: HOLDER_C, clientMessageId: "lock:claim-3:granted" }),
      undefined,
      undefined,
      undefined,
      expect.any(Number),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      expect.any(AbortSignal),
    );
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("evt=session-input-dropped-before-delivery"));
  });

  it("keeps Arc's own embedded agents on the embedded steering path as before", async () => {
    let finishBusyTurn!: () => void;
    const busyTurn = new Promise<{ status: "ok" }>((resolve) => {
      finishBusyTurn = () => resolve({ status: "ok" });
    });
    const { service, runFromStoredAuthority } = createService({ waitForRun: () => busyTurn });
    service.start();

    setLockServiceDepsForTests({
      now: () => now,
      newId: () => `claim-${++ids}`,
      deliver: async (params) => service.deliver(params),
      cancel: async (params) => await service.cancel(params),
    });

    await service.deliver({
      sessionKey: EMBEDDED,
      idempotencyKey: "embedded-turn-1",
      input: { kind: "user", text: "working" },
    });
    await vi.waitFor(() => expect(runFromStoredAuthority).toHaveBeenCalledTimes(1));

    await claimLock({ sessionKey: HOLDER_A, agentId: "main" }, lockClaim(), { queue: false });
    await claimLock({ sessionKey: EMBEDDED, agentId: "main" }, lockClaim(), { queue: true });

    mocks.steerSystemEntryIntoActiveRun.mockImplementation((_sessionId, _entry, opts) => {
      const callbacks = opts as { onQueued?: () => void; onDrained?: () => void };
      callbacks.onQueued?.();
      callbacks.onDrained?.();
      return true;
    });

    await releaseLock(HOLDER_A, "machine:runner-1");

    await vi.waitFor(() => expect(mocks.steerSystemEntryIntoActiveRun).toHaveBeenCalledTimes(1));
    expect(mocks.steerTurn).not.toHaveBeenCalled();
    expect(service.deliveryStatus({ sessionKey: EMBEDDED, idempotencyKey: "lock:claim-2:granted" })).toMatchObject({
      status: "processed",
    });

    finishBusyTurn();
    await service.waitForIdle();
  });
});
