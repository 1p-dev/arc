/**
 * Runtime-managed machine seats for coding harness sessions (T-1213).
 *
 * A harness agent's `agent_harness.seat` row names a shared lock resource and
 * seat cap (for example `machine:my-pc-agy`, 8 seats). Each harness session
 * claims a seat as its own lock holder (`sessionKey`, `agentId`, `arcTeam`) so
 * `locks.status` and `machines list` show every live session across agents and
 * projects. Seats are released whenever the session's process ends, is killed,
 * is idle/done-reaped, closes, or exits unexpectedly, and stale pre-crash seats
 * are cleared on gateway boot before restart recovery runs.
 */

import {
  registerAgentHarnessSeatChangeListener,
  type AgentHarnessSeatChangeEvent,
} from "../agents/agent-harness/seat-events.js";
import { type AgentHarnessSeat, getAgentHarness, listAgentHarnesses } from "../agents/agent-harness/store.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import type { LockBoardEntry } from "../locks/board.js";
import type { LockHolder, LockNotice, LockRow } from "../locks/types.js";
import { LOCK_LIMITS, type LockClaimInput } from "../locks/validate.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { GatewayDrainingError, isGatewayDraining, isGatewayDrainingError } from "../process/command-queue.js";
import { isAcpSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { readArcTeamPlace } from "../sessions/arc-team.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { AcpRuntimeError } from "./runtime/errors.js";

const log = createSubsystemLogger("acp/harness-seat");

/** TTL per held machine-seat claim; live processes renew well before expiry. */
export const HARNESS_SEAT_TTL_MS = 60 * 60_000;
/** Minimum interval between seat renewals for a long-running live process. */
export const HARNESS_SEAT_RENEW_INTERVAL_MS = 20 * 60_000;
/** Grace before a seat claimed at initializeSession with no spawned process yet is considered abandoned. */
const UNSTARTED_SEAT_GRACE_MS = 60_000;
/** Periodic poll fallback while waiting for a queued seat (in case a deadline sweeps without an external release). */
const QUEUED_SEAT_CHECK_INTERVAL_MS = 5_000;

export type HarnessSeatWaitInfo = {
  resource: string;
  seats: number;
  held: number;
  position: number;
  ahead: number;
  message: string;
};

export type HarnessSeatStartClaim =
  | { status: "none" }
  | { status: "held"; resource: string; seats: number; generation: number }
  | { status: "queued"; wait: HarnessSeatWaitInfo; generation: number }
  | { status: "busy"; error: string };

type TrackedHeldSeat = {
  sessionKey: string;
  resource: string;
  seats: number;
  claimedAt: number;
  renewedAt: number;
  generation: number;
};

export type HarnessSeatLockBackend = {
  claimLock: (
    holder: LockHolder,
    input: LockClaimInput,
    options: { queue: boolean },
  ) => Promise<
    | { status: "held"; renewed: boolean; board: LockBoardEntry[] }
    | { status: "queued"; position: number; board: LockBoardEntry[] }
    | { status: "busy"; board: LockBoardEntry[] }
    | { status: "kind-mismatch"; board: LockBoardEntry[] }
  >;
  releaseLock: (sessionKey: string, resource: string) => Promise<{ status: string }>;
  updateSharedLockSeats: (params: {
    resource: string;
    seats: number | undefined;
    match: (row: LockRow) => boolean;
  }) => Promise<number>;
  listActiveLocksForResource: (resource?: string) => LockRow[];
  sweepDueLocks: () => Promise<unknown>;
  registerLockNoticeSuppressor: (suppressor: (row: LockRow, notice: LockNotice) => boolean) => () => void;
  subscribeLockResourceChange: (listener: (resource: string) => void) => () => void;
  startSeatedGrants: (sessionKey: string) => Promise<void>;
};

type HarnessSeatRegistry = {
  held: Map<string, TrackedHeldSeat>;
  waiting: Map<string, { sessionKey: string; resource: string; generation: number }>;
  /** Ref-counted stream-waiting markers so overlapping gate + turn waits keep the seat held until every wait ends. */
  streamWaiting: Map<string, number>;
  sessionGen: Map<string, number>;
  nextGen: number;
  suppressorInstalled: boolean;
  seatChangeListenerInstalled: boolean;
  doneIdleMarker?: (sessionKey: string) => boolean;
  locks?: HarnessSeatLockBackend;
};

const seatRegistry = resolveGlobalSingleton<HarnessSeatRegistry>(
  Symbol.for("player-one.acp.harness-seat-registry"),
  () => ({
    held: new Map(),
    waiting: new Map(),
    streamWaiting: new Map(),
    sessionGen: new Map(),
    nextGen: 0,
    suppressorInstalled: false,
    seatChangeListenerInstalled: false,
  }),
);

/**
 * Increments or decrements `sessionKey`'s active stream-wait marker so `sweepTrackedHarnessSeats` keeps its held
 * seat alive across overlapping stream-cap waits instead of reaping it at the 60 s unstarted-seat grace.
 */
export function setHarnessSessionStreamWaiting(sessionKey: string, waiting: boolean): void {
  const key = normalizeKey(sessionKey);
  if (!seatRegistry.streamWaiting) {
    seatRegistry.streamWaiting = new Map();
  }
  const current = seatRegistry.streamWaiting.get(key) ?? 0;
  if (waiting) {
    seatRegistry.streamWaiting.set(key, current + 1);
  } else if (current <= 1) {
    seatRegistry.streamWaiting.delete(key);
  } else {
    seatRegistry.streamWaiting.set(key, current - 1);
  }
}

/** Whether `sessionKey` is currently waiting for a paired-computer process stream slot. */
export function isHarnessSessionStreamWaiting(sessionKey: string): boolean {
  return (seatRegistry.streamWaiting?.get(normalizeKey(sessionKey)) ?? 0) > 0;
}

/** Configured wait cap in ms for a harness session's seat/stream queue (defaults to `LOCK_LIMITS.defaultWaitMinutes`, 120 min). */
export function resolveAgentHarnessSeatWaitMs(sessionKey: string, fallbackMs?: number): number {
  const seat = resolveAgentHarnessSeat(sessionKey);
  if (seat?.waitMinutes !== undefined) {
    return Math.max(1_000, Math.round(seat.waitMinutes * 60_000));
  }
  if (fallbackMs !== undefined) {
    return Math.max(1, Math.round(fallbackMs));
  }
  return LOCK_LIMITS.defaultWaitMinutes * 60_000;
}

/**
 * Registers the lock-pool backend for runtime-managed machine seats (`locks/service.ts` registers itself on load).
 * Keeps `acp/harness-seat.ts` and `acp/control-plane/manager.ts` off `locks/service-state.ts` -> `plugins/runtime/index.ts`.
 */
export function registerHarnessSeatLockBackend(backend: HarnessSeatLockBackend): void {
  seatRegistry.locks = backend;
  ensureHarnessSeatChangeListener();
}

/** The session holds its seat: the lock pool starts the granted locks that waited for it. Nothing without a backend. */
export async function startSeatedGrants(sessionKey: string): Promise<void> {
  await seatRegistry.locks?.startSeatedGrants(sessionKey);
}

/** The reason on a seat Arc claims for a harness session, which tells it from a claim the session makes itself. */
function harnessSeatReason(agentId: string): string {
  return `harness session (${agentId})`;
}

/** A seat Arc claimed. A shared lock the session took with its own `lock` tool keeps the limit it stated. */
function isManagedHarnessRow(row: LockRow): boolean {
  return row.kind === "shared" && isAcpSessionKey(row.sessionKey) && row.reason === harnessSeatReason(row.agentId);
}

function isManagedHarnessRowForAgent(row: LockRow, agentId: string): boolean {
  return isManagedHarnessRow(row) && row.agentId.toLowerCase() === agentId.toLowerCase();
}

function updateTrackedHeldSeats(agentId: string, resource: string, seats: number): void {
  const targetAgent = agentId.toLowerCase();
  for (const entry of seatRegistry.held.values()) {
    if (entry.resource !== resource) {
      continue;
    }
    const entryAgent = parseAgentSessionKey(entry.sessionKey)?.agentId?.toLowerCase();
    if (entryAgent === targetAgent) {
      entry.seats = seats;
    }
  }
}

/**
 * Push a harness agent's updated machine-seat count to all active (held and
 * waiting) lock rows for that agent so newly available seats promote queued
 * sessions immediately instead of waiting for renewals.
 */
export async function syncHarnessAgentSeatClaims(event: AgentHarnessSeatChangeEvent): Promise<number> {
  const locks = getLockBackend();
  if (!locks) {
    return 0;
  }
  let changed = 0;
  if (event.nextSeat) {
    updateTrackedHeldSeats(event.agentId, event.nextSeat.resource, event.nextSeat.seats);
    changed += await locks.updateSharedLockSeats({
      resource: event.nextSeat.resource,
      seats: event.nextSeat.seats,
      match: (row) => isManagedHarnessRowForAgent(row, event.agentId),
    });
  }
  if (event.previousSeat && event.previousSeat.resource !== event.nextSeat?.resource) {
    changed += await locks.updateSharedLockSeats({
      resource: event.previousSeat.resource,
      seats: undefined,
      match: (row) => isManagedHarnessRowForAgent(row, event.agentId),
    });
  }
  return changed;
}

/**
 * Reconcile active shared ACP lock rows on `resource` against current
 * `agent_harness.seat` rows in storage so even an out-of-band config change
 * reaches running and queued sessions promptly.
 */
export async function reconcileHarnessSeatsForResource(resource: string): Promise<number> {
  const locks = getLockBackend();
  if (!locks) {
    return 0;
  }
  let active: LockRow[];
  try {
    active = locks.listActiveLocksForResource(resource);
  } catch {
    return 0;
  }
  const rowsByAgent = new Map<string, LockRow[]>();
  for (const row of active) {
    if (!isManagedHarnessRow(row)) {
      continue;
    }
    const agentId = row.agentId.toLowerCase();
    const list = rowsByAgent.get(agentId);
    if (list) {
      list.push(row);
    } else {
      rowsByAgent.set(agentId, [row]);
    }
  }
  let changed = 0;
  for (const [agentId, rows] of rowsByAgent) {
    let harness: ReturnType<typeof getAgentHarness>;
    try {
      harness = getAgentHarness(agentId);
    } catch {
      continue;
    }
    if (!harness) {
      continue;
    }
    const expectedSeats = harness.seat?.resource === resource ? harness.seat.seats : undefined;
    if (!rows.some((row) => row.seats !== expectedSeats)) {
      continue;
    }
    if (expectedSeats !== undefined) {
      updateTrackedHeldSeats(agentId, resource, expectedSeats);
    }
    changed += await locks.updateSharedLockSeats({
      resource,
      seats: expectedSeats,
      match: (row) => isManagedHarnessRowForAgent(row, agentId),
    });
  }
  return changed;
}

function ensureHarnessSeatChangeListener(): void {
  if (seatRegistry.seatChangeListenerInstalled) {
    return;
  }
  seatRegistry.seatChangeListenerInstalled = true;
  registerAgentHarnessSeatChangeListener(async (event) => {
    await syncHarnessAgentSeatClaims(event);
  });
}

ensureHarnessSeatChangeListener();

function getLockBackend(): HarnessSeatLockBackend | undefined {
  return seatRegistry.locks;
}

function requireLockBackend(): HarnessSeatLockBackend {
  const backend = seatRegistry.locks;
  if (!backend) {
    throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "Lock service is not initialized for machine seat claims.");
  }
  return backend;
}

/**
 * Registers the gateway's `markSessionDoneIdle` callback so `gateway/harness-done-reap.ts` can mark seated harness
 * sessions done-idle without importing `acp/control-plane/manager.ts` into the lifecycle chunk.
 */
export function registerHarnessDoneIdleMarker(marker: ((sessionKey: string) => boolean) | undefined): void {
  seatRegistry.doneIdleMarker = marker;
}

/** Invokes the registered gateway done-idle marker, returning false when none is registered. */
export function markHarnessSessionDoneIdle(sessionKey: string): boolean {
  return seatRegistry.doneIdleMarker?.(sessionKey) ?? false;
}

function bumpSeatGeneration(key: string): number {
  seatRegistry.nextGen += 1;
  seatRegistry.sessionGen.set(key, seatRegistry.nextGen);
  return seatRegistry.nextGen;
}

/**
 * Returns the active seat generation for `sessionKey` (held or queued), used to fence late releases from a slow
 * `stop()`, `close()`, or `lost()` so they can never drop a seat acquired by a newer turn.
 */
export function currentHarnessSeatGeneration(sessionKey: string): number | undefined {
  const key = normalizeKey(sessionKey);
  return seatRegistry.held.get(key)?.generation ?? seatRegistry.waiting.get(key)?.generation;
}

function normalizeKey(sessionKey: string): string {
  return sessionKey.trim().toLowerCase();
}

/** Ensures the runtime-managed lock notice suppressor is installed once per process. */
export function ensureHarnessSeatNoticeSuppressor(): void {
  if (seatRegistry.suppressorInstalled) {
    return;
  }
  const backend = getLockBackend();
  if (!backend) {
    return;
  }
  seatRegistry.suppressorInstalled = true;
  backend.registerLockNoticeSuppressor((row, notice) => isManagedHarnessSeatNotice(row, notice));
}

function isManagedHarnessSeatNotice(row: LockRow, notice: LockNotice): boolean {
  // Let operator breaks through so a session/operator sees why a claim was broken; suppress automated queue/expiry prose.
  if (notice === "broken") {
    return false;
  }
  const key = normalizeKey(row.sessionKey);
  if (seatRegistry.waiting.get(key)?.resource === row.resource) {
    return true;
  }
  if (seatRegistry.held.get(key)?.resource === row.resource) {
    return true;
  }
  if (!isAcpSessionKey(row.sessionKey)) {
    return false;
  }
  const configured = resolveAgentHarnessSeat(row.sessionKey);
  return configured !== null && configured.resource === row.resource;
}

/** Reads the configured machine seat for a harness session's agent, or null when unset/unreadable. */
export function resolveAgentHarnessSeat(sessionKey: string): AgentHarnessSeat | null {
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  if (!agentId) {
    return null;
  }
  try {
    return getAgentHarness(agentId)?.seat ?? null;
  } catch {
    return null;
  }
}

/** Whether a lock granted to `sessionKey` waits for its machine seat, where its turn cannot run; the seat's own claim never does. */
export function isHarnessSeatPending(sessionKey: string, resource: string): boolean {
  const seat = resolveAgentHarnessSeat(sessionKey);
  return seat !== null && seat.resource !== resource && !seatRegistry.held.has(normalizeKey(sessionKey));
}

export function buildHarnessSeatHolder(sessionKey: string): LockHolder {
  const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? "unknown";
  let arcTeam: string | undefined;
  try {
    arcTeam = readArcTeamPlace(sessionKey, (key) => loadSessionEntry(key).entry)?.team;
  } catch {
    // Best-effort team lookup; a missing store never blocks seat claiming.
  }
  return {
    sessionKey,
    agentId,
    ...(arcTeam ? { arcTeam } : {}),
  };
}

export function formatSeatWaitMessage(params: { resource: string; position: number }): string {
  const ahead = Math.max(0, params.position - 1);
  return `waiting for a seat on ${params.resource}; ${ahead} ahead`;
}

export function formatSeatFullError(params: {
  resource: string;
  seats: number;
  board: readonly LockBoardEntry[];
}): string {
  const holders = params.board.filter((entry) => entry.state === "held");
  const held = holders.length;
  const who = holders
    .slice(0, 4)
    .map((entry) => entry.sessionKey)
    .join(", ");
  const more = holders.length > 4 ? `, +${holders.length - 4} more` : "";
  return (
    `Machine seat full: ${params.resource} has ${held}/${params.seats} seats held` +
    `${who ? ` (${who}${more})` : ""}. Wait for a session to finish or configure harness.seat.onFull as "queue".`
  );
}

function seatWaitInfoFromBoard(params: {
  resource: string;
  seats: number;
  position: number;
  board: readonly LockBoardEntry[];
}): HarnessSeatWaitInfo {
  const held = params.board.filter((entry) => entry.state === "held").length;
  const ahead = Math.max(0, params.position - 1);
  return {
    resource: params.resource,
    seats: params.seats,
    held,
    position: params.position,
    ahead,
    message: formatSeatWaitMessage({ resource: params.resource, position: params.position }),
  };
}

function seatWaitInfoFromRows(params: {
  sessionKey: string;
  resource: string;
  seats: number;
  rows: readonly LockRow[];
}): { state: "held" } | { state: "waiting"; wait: HarnessSeatWaitInfo } | { state: "gone" } {
  const target = normalizeKey(params.sessionKey);
  const mine = params.rows.find((row) => normalizeKey(row.sessionKey) === target);
  if (!mine) {
    return { state: "gone" };
  }
  if (mine.state === "held") {
    return { state: "held" };
  }
  const waiters = params.rows.filter((row) => row.state === "waiting");
  const idx = waiters.findIndex((row) => row.id === mine.id);
  const position = idx >= 0 ? idx + 1 : 1;
  const held = params.rows.filter((row) => row.state === "held").length;
  const ahead = Math.max(0, position - 1);
  return {
    state: "waiting",
    wait: {
      resource: params.resource,
      seats: params.seats,
      held,
      position,
      ahead,
      message: formatSeatWaitMessage({ resource: params.resource, position }),
    },
  };
}

function seatClaimInput(seat: AgentHarnessSeat, agentId: string) {
  const waitMinutes = seat.waitMinutes ?? LOCK_LIMITS.defaultWaitMinutes;
  return {
    resource: seat.resource,
    kind: "shared" as const,
    seats: seat.seats,
    reason: harnessSeatReason(agentId),
    ttlMs: HARNESS_SEAT_TTL_MS,
    waitMs: Math.max(1_000, Math.round(waitMinutes * 60_000)),
    wakeMode: "wake" as const,
  };
}

/**
 * Claims (or queues) a machine seat when a harness session is initialized.
 * When `onFull === "refuse"` and full, returns `{ status: "busy", error }` so the caller aborts cleanly.
 * When `onFull === "queue"` and full, enters the shared lock FIFO queue and returns `{ status: "queued", wait }`.
 */
export async function claimHarnessSeatForStart(params: {
  sessionKey: string;
  seat?: AgentHarnessSeat | null;
  now?: () => number;
}): Promise<HarnessSeatStartClaim> {
  const seat = params.seat !== undefined ? params.seat : resolveAgentHarnessSeat(params.sessionKey);
  if (!seat) {
    return { status: "none" };
  }
  ensureHarnessSeatNoticeSuppressor();
  if (params.seat === undefined) {
    await reconcileHarnessSeatsForResource(seat.resource).catch(() => 0);
  }
  const locks = requireLockBackend();
  const holder = buildHarnessSeatHolder(params.sessionKey);
  const outcome = await locks.claimLock(holder, seatClaimInput(seat, holder.agentId), {
    queue: seat.onFull === "queue",
  });
  const now = (params.now ?? Date.now)();
  const key = normalizeKey(params.sessionKey);
  if (outcome.status === "held") {
    const generation = bumpSeatGeneration(key);
    seatRegistry.waiting.delete(key);
    seatRegistry.held.set(key, {
      sessionKey: params.sessionKey,
      resource: seat.resource,
      seats: seat.seats,
      claimedAt: now,
      renewedAt: now,
      generation,
    });
    log.info(
      `evt=harness-seat-claimed session=${params.sessionKey} resource=${seat.resource} seats=${seat.seats} renewed=${outcome.renewed}`,
    );
    return { status: "held", resource: seat.resource, seats: seat.seats, generation };
  }
  if (outcome.status === "queued") {
    const generation = bumpSeatGeneration(key);
    const wait = seatWaitInfoFromBoard({
      resource: seat.resource,
      seats: seat.seats,
      position: outcome.position,
      board: outcome.board,
    });
    log.info(
      `evt=harness-seat-queued session=${params.sessionKey} resource=${seat.resource} position=${wait.position} ahead=${wait.ahead} held=${wait.held}/${seat.seats}`,
    );
    return { status: "queued", wait, generation };
  }
  const error =
    outcome.status === "kind-mismatch"
      ? `Machine seat ${seat.resource} is already held exclusively by this session.`
      : formatSeatFullError({ resource: seat.resource, seats: seat.seats, board: outcome.board });
  log.info(
    `evt=harness-seat-refused session=${params.sessionKey} resource=${seat.resource} seats=${seat.seats} status=${outcome.status}`,
  );
  return { status: "busy", error };
}

/**
 * Ensures `sessionKey` holds its configured machine seat before spawning or reopening a harness process.
 * If queued (`onFull: "queue"`), waits in-process until promoted, aborted, or wait-expired.
 */
export async function acquireHarnessSeatForProcess(params: {
  sessionKey: string;
  seat?: AgentHarnessSeat | null;
  signal?: AbortSignal;
  onWaiting?: (wait: HarnessSeatWaitInfo) => void | Promise<void>;
  onGranted?: () => void | Promise<void>;
  now?: () => number;
}): Promise<{ acquired: boolean; resource?: string; generation?: number }> {
  const seat = params.seat !== undefined ? params.seat : resolveAgentHarnessSeat(params.sessionKey);
  if (!seat) {
    return { acquired: false };
  }
  if (params.signal?.aborted) {
    throw new AcpRuntimeError("ACP_TURN_FAILED", "ACP operation aborted.");
  }
  ensureHarnessSeatNoticeSuppressor();
  const initial = await claimHarnessSeatForStart({
    sessionKey: params.sessionKey,
    seat,
    ...(params.now ? { now: params.now } : {}),
  });
  if (initial.status === "none") {
    return { acquired: false };
  }
  if (initial.status === "held") {
    return { acquired: true, resource: initial.resource, generation: initial.generation };
  }
  if (initial.status === "busy") {
    throw new AcpRuntimeError("ACP_TURN_FAILED", initial.error);
  }

  const key = normalizeKey(params.sessionKey);
  const waitGeneration = initial.generation;
  seatRegistry.waiting.set(key, { sessionKey: params.sessionKey, resource: seat.resource, generation: waitGeneration });
  let lastMessage = initial.wait.message;
  try {
    await params.onWaiting?.(initial.wait);
    await waitForSeatGrant({
      sessionKey: params.sessionKey,
      seat,
      explicitSeat: params.seat !== undefined,
      signal: params.signal,
      onPositionChange: (wait) => {
        if (wait.message !== lastMessage) {
          lastMessage = wait.message;
          void Promise.resolve(params.onWaiting?.(wait)).catch(() => {});
        }
      },
    });
    const now = (params.now ?? Date.now)();
    const grantedSeats =
      (params.seat !== undefined ? params.seat : resolveAgentHarnessSeat(params.sessionKey))?.seats ?? seat.seats;
    const generation = bumpSeatGeneration(key);
    seatRegistry.waiting.delete(key);
    seatRegistry.held.set(key, {
      sessionKey: params.sessionKey,
      resource: seat.resource,
      seats: grantedSeats,
      claimedAt: now,
      renewedAt: now,
      generation,
    });
    log.info(`evt=harness-seat-granted session=${params.sessionKey} resource=${seat.resource} seats=${grantedSeats}`);
    await params.onGranted?.();
    return { acquired: true, resource: seat.resource, generation };
  } catch (error) {
    if (seatRegistry.waiting.get(key)?.generation === waitGeneration) {
      seatRegistry.waiting.delete(key);
    }
    if (params.signal?.aborted || isGatewayDrainingError(error)) {
      await releaseHarnessSeat({
        sessionKey: params.sessionKey,
        resource: seat.resource,
        why: params.signal?.aborted ? "wait-aborted" : "gateway-draining",
        expectedGeneration: waitGeneration,
      }).catch(() => {});
    }
    throw error;
  }
}

async function waitForSeatGrant(params: {
  sessionKey: string;
  seat: AgentHarnessSeat;
  explicitSeat?: boolean;
  signal?: AbortSignal;
  onPositionChange?: (wait: HarnessSeatWaitInfo) => void;
}): Promise<void> {
  const { sessionKey, seat, explicitSeat, signal } = params;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let unsub: (() => void) | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;

    const cleanup = () => {
      if (unsub) {
        unsub();
        unsub = undefined;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (err?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };

    const check = () => {
      if (settled) {
        return;
      }
      if (signal?.aborted) {
        finish(new AcpRuntimeError("ACP_TURN_FAILED", "ACP operation aborted."));
        return;
      }
      let rows: LockRow[];
      try {
        rows = requireLockBackend().listActiveLocksForResource(seat.resource);
      } catch {
        return;
      }
      const liveSeats = (!explicitSeat ? resolveAgentHarnessSeat(sessionKey)?.seats : undefined) ?? seat.seats;
      const status = seatWaitInfoFromRows({
        sessionKey,
        resource: seat.resource,
        seats: liveSeats,
        rows,
      });
      if (isGatewayDraining()) {
        finish(new GatewayDrainingError());
        return;
      }
      if (status.state === "held") {
        finish();
        return;
      }
      if (status.state === "gone") {
        finish(
          new AcpRuntimeError(
            "ACP_TURN_FAILED",
            `Stopped waiting for a seat on ${seat.resource}: the wait timed out or was cancelled.`,
          ),
        );
        return;
      }
      params.onPositionChange?.(status.wait);
    };

    const onAbort = () => {
      finish(new AcpRuntimeError("ACP_TURN_FAILED", "ACP operation aborted."));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const locks = requireLockBackend();
    unsub = locks.subscribeLockResourceChange((resource) => {
      if (resource === seat.resource) {
        check();
      }
    });
    pollTimer = setInterval(() => {
      void (explicitSeat ? Promise.resolve(0) : reconcileHarnessSeatsForResource(seat.resource).catch(() => 0))
        .then(() => locks.sweepDueLocks().catch(() => 0))
        .finally(() => check());
    }, QUEUED_SEAT_CHECK_INTERVAL_MS);
    pollTimer.unref?.();

    // Check once immediately after subscribing so a grant between claimLock and subscribe is never missed.
    check();
  });
}

/** Releases a harness session's machine seat (or queued wait) on `resource`. Best-effort; never throws. */
export async function releaseHarnessSeat(params: {
  sessionKey: string;
  resource?: string;
  why: string;
  /** When set, skips the release if a newer seat claim/wait has superseded this generation (F2 fence). */
  expectedGeneration?: number;
}): Promise<boolean> {
  const key = normalizeKey(params.sessionKey);
  const latestGen = seatRegistry.sessionGen.get(key);
  if (params.expectedGeneration !== undefined && latestGen !== undefined && latestGen !== params.expectedGeneration) {
    log.info(
      `evt=harness-seat-release-skipped session=${params.sessionKey} why=${params.why} expectedGen=${params.expectedGeneration} currentGen=${latestGen}`,
    );
    return false;
  }
  const tracked = seatRegistry.held.get(key) ?? seatRegistry.waiting.get(key);
  const resource = params.resource ?? tracked?.resource ?? resolveAgentHarnessSeat(params.sessionKey)?.resource;
  seatRegistry.held.delete(key);
  seatRegistry.waiting.delete(key);
  if (!resource) {
    return false;
  }
  const locks = getLockBackend();
  if (!locks) {
    return false;
  }
  try {
    const outcome = await locks.releaseLock(params.sessionKey, resource);
    if (outcome.status === "released" || outcome.status === "left") {
      log.info(
        `evt=harness-seat-released session=${params.sessionKey} resource=${resource} status=${outcome.status} why=${params.why}`,
      );
      return true;
    }
    return false;
  } catch (error) {
    log.warn(
      `evt=harness-seat-release-failed session=${params.sessionKey} resource=${resource} why=${params.why} error=${String(error)}`,
    );
    return false;
  }
}

/** Releases every runtime-tracked machine seat (called on gateway/runtime shutdown). Never throws. */
export async function releaseAllTrackedHarnessSeats(why: string): Promise<number> {
  // Drop queued waiters before releasing held seats so shutdown never promotes a waiting turn into a stopping runtime.
  const entries = [
    ...new Map(
      [...seatRegistry.waiting.entries(), ...seatRegistry.held.entries()].map(([key, value]) => [key, value]),
    ).values(),
  ];
  let released = 0;
  for (const entry of entries) {
    if (await releaseHarnessSeat({ sessionKey: entry.sessionKey, resource: entry.resource, why })) {
      released += 1;
    }
  }
  return released;
}

/**
 * Periodic liveness check & renewal for tracked harness seats:
 * - Renews seats whose session process is still alive before TTL expiry.
 * - Releases seats whose process died/ended without hitting an event hook, or that never started past the grace window.
 */
export async function sweepTrackedHarnessSeats(params: {
  sessionState: (sessionKey: string) => { alive: boolean; started: boolean; inUse?: boolean } | undefined;
  now?: () => number;
}): Promise<{ renewed: number; released: number }> {
  const now = (params.now ?? Date.now)();
  let renewed = 0;
  let released = 0;
  for (const [key, entry] of Array.from(seatRegistry.held.entries())) {
    const state = params.sessionState(entry.sessionKey);
    const inUse = state?.inUse === true || (seatRegistry.streamWaiting?.get(key) ?? 0) > 0;
    // A session held in use (mid-turn, reopening after a done/idle reap, or waiting for a paired-computer stream slot)
    // is never treated as dead (F1). A fresh session that never opened past the grace window is reaped too.
    const dead = state
      ? !inUse &&
        ((state.started && !state.alive) || (!state.started && now - entry.claimedAt >= UNSTARTED_SEAT_GRACE_MS))
      : !inUse && now - entry.claimedAt >= UNSTARTED_SEAT_GRACE_MS;
    if (dead) {
      if (
        await releaseHarnessSeat({
          sessionKey: entry.sessionKey,
          resource: entry.resource,
          why: "process-dead",
          expectedGeneration: entry.generation,
        })
      ) {
        released += 1;
      }
      continue;
    }
    const configuredSeat = resolveAgentHarnessSeat(entry.sessionKey);
    if (
      (state?.alive || inUse) &&
      configuredSeat &&
      configuredSeat.resource === entry.resource &&
      configuredSeat.seats !== entry.seats
    ) {
      await reconcileHarnessSeatsForResource(entry.resource).catch(() => 0);
    }
    if ((state?.alive || inUse) && now - entry.renewedAt >= HARNESS_SEAT_RENEW_INTERVAL_MS) {
      const seat = configuredSeat ?? {
        resource: entry.resource,
        seats: entry.seats,
        onFull: "queue" as const,
      };
      const holder = buildHarnessSeatHolder(entry.sessionKey);
      const locks = getLockBackend();
      if (!locks) {
        continue;
      }
      try {
        const outcome = await locks.claimLock(holder, seatClaimInput(seat, holder.agentId), { queue: false });
        if (outcome.status === "held") {
          const current = seatRegistry.held.get(key);
          if (current) {
            current.seats = seat.seats;
            current.renewedAt = now;
          }
          renewed += 1;
        }
      } catch (error) {
        log.warn(
          `evt=harness-seat-renew-failed session=${entry.sessionKey} resource=${entry.resource} error=${String(error)}`,
        );
      }
    }
  }
  return { renewed, released };
}

/**
 * Boot reconciliation (before restart recovery): releases stale machine-seat lock claims held by harness sessions
 * from a previous process/crash so dead sessions never wedge a machine seat pool after a restart.
 */
export async function reconcileStaleHarnessSeatsOnBoot(): Promise<number> {
  ensureHarnessSeatNoticeSuppressor();
  let rows: ReturnType<typeof listAgentHarnesses>;
  try {
    rows = listAgentHarnesses();
  } catch {
    return 0;
  }
  const seatByAgent = new Map<string, string>();
  const resources = new Set<string>();
  for (const row of rows) {
    if (row.seat) {
      seatByAgent.set(row.agentId.toLowerCase(), row.seat.resource);
      resources.add(row.seat.resource);
    }
  }
  if (resources.size === 0) {
    return 0;
  }
  const locks = getLockBackend();
  if (!locks) {
    return 0;
  }
  let released = 0;
  for (const resource of resources) {
    let active: LockRow[];
    try {
      active = locks.listActiveLocksForResource(resource);
    } catch {
      continue;
    }
    for (const lock of active) {
      if (!isAcpSessionKey(lock.sessionKey)) {
        continue;
      }
      const agentId = parseAgentSessionKey(lock.sessionKey)?.agentId?.toLowerCase();
      if (!agentId || seatByAgent.get(agentId) !== resource) {
        continue;
      }
      if (await releaseHarnessSeat({ sessionKey: lock.sessionKey, resource, why: "boot-reconcile" })) {
        released += 1;
      }
    }
  }
  if (released > 0) {
    log.info(`evt=harness-seat-boot-reconciled released=${released}`);
  }
  return released;
}

/** Clears in-memory tracked seats for tests. */
export function resetHarnessSeatRegistryForTests(): void {
  seatRegistry.held.clear();
  seatRegistry.waiting.clear();
  seatRegistry.streamWaiting?.clear();
  seatRegistry.sessionGen.clear();
  seatRegistry.nextGen = 0;
  seatRegistry.doneIdleMarker = undefined;
}
