import { createHash, randomUUID } from "node:crypto";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { withoutPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  parseSidekickProcessStreamLimit,
  SIDEKICK_PROCESS_STREAM_END_REASONS,
  SIDEKICK_PROCESS_STREAM_EXIT_EVENT,
  SIDEKICK_PROCESS_STREAM_ID_PATTERN,
  SIDEKICK_PROCESS_STREAM_MAX_CHUNK_BYTES,
  SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT,
  SIDEKICK_PROCESS_STREAM_RELAY_EVENT,
  SIDEKICK_STREAM_LIMIT_COUNT,
} from "./sidekick-process-stream.js";

const streamLog = createSubsystemLogger("node-process-streams");

/**
 * The one place a Sidekick process stream is reachable from on the gateway.
 *
 * `process.stream.output` and `process.stream.exit` arrive as node events on
 * the node's own connection; the transport that opened the stream registers
 * its id here first, then asks the computer to open it, because the first
 * output can beat the open's answer. This seam puts the events in order and
 * hands them on: a seq already seen is dropped (the companion resends an event
 * whose answer it lost), and a gap, which the companion never makes, ends the
 * stream rather than handing on a stream with bytes missing.
 *
 * An event for an id nobody registered, or registered by another computer,
 * answers `unknown`, and the node event handler tells the companion so, which
 * ends that stream there. Nothing here logs what a stream carries.
 *
 * One event is held at a time. While the reader is behind, the answer to the
 * newest event waits, and a resend of that same event (the companion's
 * request timed out) waits with it rather than being answered at once, so an
 * honest companion never sends the next one until there is room. A next event
 * that arrives while one is held can only come from a companion that does not
 * wait, and it ends the stream: the gateway's memory is not the companion's
 * to grow.
 *
 * On `globalThis` for the reason `node-shell-runs.ts` is: the plugin loader can
 * evaluate a module twice.
 */
const NODE_PROCESS_STREAMS_KEY = Symbol.for("player-one.nodeProcessStreams");
const NODE_PROCESS_STREAM_WAITERS_KEY = Symbol.for("player-one.nodeProcessStreamSlotWaiters");

export type NodeProcessStreamExit = {
  exitCode: number | null;
  signal: number | null;
  reason: string;
};

/**
 * Who holds a stream's slot on its computer, for the cap (`SIDEKICK_STREAM_LIMIT`): named in a refusal and in the
 * status, and, when it can be let go, reclaimed for an open that hit the cap (`node-process-stream-client.ts`).
 */
export type NodeProcessStreamHolder = {
  /** Who it is for, as a person reads it: a session key, or the harness of a shared adapter. Never a secret. */
  owner: string;
  /** The computer's name as the operator knows it, for the status; the node id stands in without one. */
  computer?: string;
  /**
   * Since when its owner has used it for nothing (epoch ms), or undefined while it is in use (a turn runs or starts on
   * it). Only an idle holder is ever reclaimed.
   */
  idleSince?: () => number | undefined;
  /**
   * Ends the process its owner keeps between uses, so the slot is free, and leaves the owner to start it again when it
   * next needs it. Called only while `idleSince` answers a time; resolves once the stream has ended.
   */
  reclaim?: () => Promise<void>;
};

export type NodeProcessStreamListener = {
  /** The computer the stream was opened on; an event from any other is not this stream's. */
  nodeId: string;
  /** Who holds its slot; a stream with none is named as unnamed and never reclaimed. */
  holder?: NodeProcessStreamHolder;
  /**
   * The next chunk, in order. A promise holds the node event's answer until it
   * settles, which is how a reader that is behind slows the computer down.
   */
  onOutput: (stream: "stdout" | "stderr", data: Uint8Array) => void | Promise<void>;
  /**
   * A relay connection's bytes, or its end (`data` null), for a stream opened with a relay. Answered at once, never
   * held: what the bytes ask for is answered later by the relay's own verbs, so a slow answer never holds the output.
   * A stream without one is broken by a relay event, which an honest companion never sends it.
   */
  onRelay?: (conn: number, data: Uint8Array | null) => void;
  /** The last event. */
  onExit: (exit: NodeProcessStreamExit) => void;
  /** The stream cannot go on: a gap in the series. The listener is released. */
  onBroken: (why: string) => void;
  /**
   * Asks the computer to end the process and waits for it to go: what the gateway's close calls for every stream
   * still registered, while the computer is still connected (`endAllNodeProcessStreams`). It goes with the entry, so a
   * stream that has ended leaves nothing behind.
   */
  stop?: () => Promise<void>;
};

type Entry = {
  listener: NodeProcessStreamListener;
  lastSeq: number;
  /** The newest output's delivery while it is held, so a resend of it waits too. */
  held?: Promise<void>;
};

type StreamSlotQueueEntry = {
  id: string;
  nodeId: string;
  owner: string;
  wake: () => void;
};

export type StreamSlotWaitInfo = {
  nodeId: string;
  computerName: string;
  cap: number;
  held: number;
  position: number;
  ahead: number;
  message: string;
};

export type WaitForNodeProcessStreamSlotResult =
  | { granted: true; waited: boolean; reclaimed: boolean }
  | { granted: false; reason: "aborted" | "disconnected" | "timeout"; message: string };

type StreamSlotReservation = {
  expiresAt: number;
  /** Whether the queue already reclaimed one idle stream for this open (#733: at most one reclaim per open). */
  reclaimed: boolean;
};

const DEFAULT_STREAM_RESERVATION_MS = 15_000;
const DEFAULT_STREAM_QUEUE_POLL_MS = 1_000;
const MAX_NAMED_SLOT_HOLDERS = 16;

const entries = resolveGlobalSingleton<Map<string, Entry>>(NODE_PROCESS_STREAMS_KEY, () => new Map<string, Entry>());
const slotState = resolveGlobalSingleton<{
  waiters: Map<string, Set<() => void>>;
  queueWaiters: Map<string, Set<() => void>>;
  generation: Map<string, number>;
  fifoQueues: Map<string, StreamSlotQueueEntry[]>;
  reservations: Map<string, Map<string, StreamSlotReservation>>;
  /** Per-node limit learned from a live `SIDEKICK_STREAM_LIMIT` refusal (`details.limit`), cleared on disconnect. */
  observedLimits: Map<string, number>;
}>(NODE_PROCESS_STREAM_WAITERS_KEY, () => ({
  waiters: new Map(),
  queueWaiters: new Map(),
  generation: new Map(),
  fifoQueues: new Map(),
  reservations: new Map(),
  observedLimits: new Map(),
}));

function observedLimitsMap(): Map<string, number> {
  if (!slotState.observedLimits) {
    slotState.observedLimits = new Map();
  }
  return slotState.observedLimits;
}

/**
 * Records a per-connection stream limit reported by Sidekick in a `SIDEKICK_STREAM_LIMIT` refusal's `details.limit`.
 * Sidekick's own refusal is authoritative (it may raise or lower the effective limit for the current connection).
 */
export function recordNodeProcessStreamObservedLimit(nodeId: string, limit: unknown): number | undefined {
  const parsed = parseSidekickProcessStreamLimit(limit);
  if (parsed === undefined) {
    return undefined;
  }
  const map = observedLimitsMap();
  const prev = map.get(nodeId);
  map.set(nodeId, parsed);
  if (prev === undefined || parsed !== prev) {
    wakeNodeQueueWaiters(nodeId);
  }
  return parsed;
}

/** Clears any refusal-observed stream limit for `nodeId` (called on disconnect and register so reconnects re-read caps). */
export function clearNodeProcessStreamObservedLimit(nodeId: string): void {
  if (slotState.observedLimits?.delete(nodeId)) {
    wakeNodeQueueWaiters(nodeId);
  }
}

/**
 * Resolves the effective per-connection process stream limit for `nodeId`:
 * 1. Authoritative limit observed in a `SIDEKICK_STREAM_LIMIT` refusal (`details.limit`) on the current connection,
 * 2. Valid limit advertised by the node (`sidekick.process:stream-limit:<N>`),
 * 3. Default `SIDEKICK_STREAM_LIMIT_COUNT` (16).
 */
export function resolveNodeProcessStreamLimit(nodeId: string, advertisedLimit?: unknown): number {
  const observed = slotState.observedLimits?.get(nodeId);
  if (observed !== undefined) {
    return observed;
  }
  const advertised = parseSidekickProcessStreamLimit(advertisedLimit);
  if (advertised !== undefined) {
    return advertised;
  }
  return SIDEKICK_STREAM_LIMIT_COUNT;
}

function wakeNodeQueueWaiters(nodeId: string): void {
  const waiters = slotState.queueWaiters.get(nodeId);
  if (!waiters || waiters.size === 0) {
    return;
  }
  for (const wake of Array.from(waiters)) {
    wake();
  }
}

function subscribeNodeQueueWaiter(nodeId: string, wake: () => void): () => void {
  let set = slotState.queueWaiters.get(nodeId);
  if (!set) {
    set = new Set();
    slotState.queueWaiters.set(nodeId, set);
  }
  set.add(wake);
  return () => {
    const current = slotState.queueWaiters.get(nodeId);
    if (!current) {
      return;
    }
    current.delete(wake);
    if (current.size === 0) {
      slotState.queueWaiters.delete(nodeId);
    }
  };
}

function pruneExpiredReservations(nodeId: string, nowMs: number): Map<string, StreamSlotReservation> | undefined {
  const map = slotState.reservations.get(nodeId);
  if (!map) {
    return undefined;
  }
  for (const [owner, reservation] of map) {
    if (reservation.expiresAt <= nowMs) {
      map.delete(owner);
    }
  }
  if (map.size === 0) {
    slotState.reservations.delete(nodeId);
    return undefined;
  }
  return map;
}

function effectiveOccupiedSlots(nodeId: string, exceptOwner: string | undefined, nowMs: number): number {
  let count = nodeProcessStreamCountForNode(nodeId);
  const reserved = pruneExpiredReservations(nodeId, nowMs);
  if (reserved) {
    for (const owner of reserved.keys()) {
      if (exceptOwner !== undefined && owner === exceptOwner) {
        continue;
      }
      count += 1;
    }
  }
  return count;
}

/** Whether `owner` currently holds a short handoff reservation for a stream slot on `nodeId`. */
export function hasNodeProcessStreamSlotReservation(nodeId: string, owner: string, nowMs = Date.now()): boolean {
  const reserved = pruneExpiredReservations(nodeId, nowMs);
  return Boolean(reserved?.has(owner));
}

/**
 * Consumes `owner`'s handoff reservation on `nodeId` when opening its real stream, returning whether the queue
 * already spent this open's single idle reclaim (#733).
 */
export function consumeNodeProcessStreamSlotReservation(
  nodeId: string,
  owner: string,
  nowMs = Date.now(),
): { reclaimed: boolean } | undefined {
  const reserved = pruneExpiredReservations(nodeId, nowMs);
  const existing = reserved?.get(owner);
  if (!existing || !reserved) {
    return undefined;
  }
  reserved.delete(owner);
  if (reserved.size === 0) {
    slotState.reservations.delete(nodeId);
  }
  return { reclaimed: existing.reclaimed };
}

function reserveNodeProcessStreamSlot(
  nodeId: string,
  owner: string,
  nowMs = Date.now(),
  ttlMs = DEFAULT_STREAM_RESERVATION_MS,
  reclaimed = false,
): void {
  let reserved = pruneExpiredReservations(nodeId, nowMs);
  if (!reserved) {
    reserved = new Map();
    slotState.reservations.set(nodeId, reserved);
  }
  const previous = reserved.get(owner);
  reserved.set(owner, {
    expiresAt: nowMs + ttlMs,
    reclaimed: reclaimed || previous?.reclaimed === true,
  });
}

/** Releases a handoff stream-slot reservation held by `owner` on `nodeId` (if any) and wakes queued waiters. */
export function releaseNodeProcessStreamSlotReservation(nodeId: string, owner: string): void {
  const reserved = slotState.reservations.get(nodeId);
  if (!reserved?.delete(owner)) {
    return;
  }
  if (reserved.size === 0) {
    slotState.reservations.delete(nodeId);
  }
  wakeNodeQueueWaiters(nodeId);
}

/** The sentence a cap refusal ends with: who holds the computer's slots, as the gateway knows them. */
export function describeSlotHolders(owners: readonly string[], unnamed: number): string {
  if (owners.length === 0 && unnamed === 0) {
    return "This gateway holds none of them, so they are another gateway's or still ending on the computer.";
  }
  const named = owners.slice(0, MAX_NAMED_SLOT_HOLDERS);
  const more = owners.length - named.length + unnamed;
  const list = [...named, ...(more > 0 ? [`${more} more with no session named`] : [])].join(", ");
  return `This gateway's streams there are held by: ${list}. Stop or end one of those sessions to free a slot.`;
}

function formatStreamSlotWaitMessage(params: {
  computerName: string;
  held: number;
  cap: number;
  ahead: number;
}): string {
  return `waiting for a stream slot on ${params.computerName} (${params.held}/${params.cap} streams in use); ${params.ahead} ahead`;
}

/** Monotonic count of opened streams that have ended on `nodeId`, so slot waiters never miss a wake while an open is in flight. */
export function nodeProcessStreamSlotGeneration(nodeId: string): number {
  return slotState.generation.get(nodeId) ?? 0;
}

/**
 * Subscribe to be woken when an open process stream on `nodeId` ends and frees a slot on its Sidekick connection.
 * Returns the unsubscribe function.
 */
export function onNodeProcessStreamSlotFreed(nodeId: string, wake: () => void): () => void {
  let set = slotState.waiters.get(nodeId);
  if (!set) {
    set = new Set();
    slotState.waiters.set(nodeId, set);
  }
  set.add(wake);
  return () => {
    const current = slotState.waiters.get(nodeId);
    if (!current) {
      return;
    }
    current.delete(wake);
    if (current.size === 0) {
      slotState.waiters.delete(nodeId);
    }
  };
}

/** Notify waiters on `nodeId` that a stream occupying a slot on that computer has ended. */
export function notifyNodeProcessStreamSlotFreed(nodeId: string): void {
  slotState.generation.set(nodeId, (slotState.generation.get(nodeId) ?? 0) + 1);
  const waiters = slotState.waiters.get(nodeId);
  if (waiters && waiters.size > 0) {
    for (const wake of Array.from(waiters)) {
      wake();
    }
  }
  wakeNodeQueueWaiters(nodeId);
}

/**
 * Notify queued FIFO stream-slot waiters on `nodeId` that a stream holder transitioned to idle so the head waiter can
 * reclaim it immediately under #733's idle-reclaim rules instead of waiting for idle/done reaper timers.
 */
export function notifyNodeProcessStreamSlotIdle(nodeId: string): void {
  wakeNodeQueueWaiters(nodeId);
}

/** Notify all stream-slot waiters on `nodeId` that the computer disconnected so waits fail cleanly without polling. */
export function notifyNodeProcessStreamNodeDisconnected(nodeId: string): void {
  clearNodeProcessStreamObservedLimit(nodeId);
  const waiters = slotState.waiters.get(nodeId);
  if (waiters && waiters.size > 0) {
    for (const wake of Array.from(waiters)) {
      wake();
    }
  }
  wakeNodeQueueWaiters(nodeId);
}

/** Number of sessions currently queued in the per-computer FIFO stream-slot queue for `nodeId`. */
export function nodeProcessStreamQueueLength(nodeId: string): number {
  return slotState.fifoQueues.get(nodeId)?.length ?? 0;
}

/**
 * Checks whether opening a new stream for `owner` on `nodeId` would queue behind the per-computer stream cap, without
 * modifying queue state. Used at session start (`initializeSession`) and by `session-input`'s pre-claim gate.
 */
export function previewNodeProcessStreamWait(params: {
  nodeId: string;
  computerName?: string;
  owner: string;
  cap?: number;
  now?: () => number;
}): { waiting: boolean; info: StreamSlotWaitInfo } {
  const nowMs = (params.now ?? Date.now)();
  const cap = resolveNodeProcessStreamLimit(params.nodeId, params.cap);
  const computerName = params.computerName?.trim() || params.nodeId;
  const held = Math.min(cap, effectiveOccupiedSlots(params.nodeId, params.owner, nowMs));
  const queue = slotState.fifoQueues.get(params.nodeId) ?? [];
  const existingIdx = queue.findIndex((entry) => entry.owner === params.owner);
  if (hasNodeProcessStreamSlotReservation(params.nodeId, params.owner, nowMs)) {
    return {
      waiting: false,
      info: {
        nodeId: params.nodeId,
        computerName,
        cap,
        held,
        position: 0,
        ahead: 0,
        message: formatStreamSlotWaitMessage({ computerName, held, cap, ahead: 0 }),
      },
    };
  }
  const hasAhead = existingIdx > 0 || (existingIdx === -1 && queue.length > 0);
  const atCap = effectiveOccupiedSlots(params.nodeId, params.owner, nowMs) >= cap;
  const reclaimable =
    atCap && !hasAhead
      ? reclaimableNodeProcessStream({ nodeId: params.nodeId, exceptStreamId: "", exceptOwner: params.owner })
      : undefined;
  const waiting = hasAhead || (atCap && !reclaimable);
  const ahead = existingIdx >= 0 ? existingIdx : queue.length;
  const position = ahead + 1;
  return {
    waiting,
    info: {
      nodeId: params.nodeId,
      computerName,
      cap,
      held,
      position,
      ahead,
      message: formatStreamSlotWaitMessage({ computerName, held, cap, ahead }),
    },
  };
}

async function tryReclaimIdleStreamForQueue(nodeId: string, owner: string): Promise<boolean> {
  const victim = reclaimableNodeProcessStream({ nodeId, exceptStreamId: "", exceptOwner: owner });
  if (!victim) {
    return false;
  }
  streamLog.warn(
    `evt=process-stream-slot-reclaimed node=${nodeId} owner=${victim.holder.owner} idleMs=${Math.max(0, Date.now() - victim.idleSince)} for=${owner}`,
  );
  try {
    await victim.holder.reclaim();
  } catch (error) {
    streamLog.warn(
      `evt=process-stream-slot-reclaim-failed node=${nodeId} owner=${victim.holder.owner} error=${JSON.stringify(String(error))}`,
    );
  }
  // Return true once a reclaim has been attempted so this open spends its single reclaim budget (#733) even if the
  // victim's reclaim threw or did not immediately free a slot.
  return true;
}

/**
 * Waits in strict per-computer FIFO order until a Sidekick process stream slot is available for `owner` on `nodeId`
 * (either freed, or reclaimed from at most one idle non-shared holder under #733 rules), and reserves a short handoff
 * slot so the promoted session can claim its input and open its stream without being overtaken.
 */
export async function waitForNodeProcessStreamSlot(params: {
  nodeId: string;
  computerName?: string;
  owner: string;
  waitMs: number;
  cap?: number;
  /** True when Sidekick itself refused `process.stream.open` with `SIDEKICK_STREAM_LIMIT` despite local count < cap. */
  forceQueue?: boolean;
  /** True when this open already spent its single #733 idle reclaim in an earlier pass. */
  alreadyReclaimed?: boolean;
  connected: () => boolean;
  signal?: AbortSignal;
  now?: () => number;
  pollMs?: number;
  reservationTtlMs?: number;
  onWaiting?: (info: StreamSlotWaitInfo) => void | Promise<void>;
  onGranted?: () => void | Promise<void>;
}): Promise<WaitForNodeProcessStreamSlotResult> {
  const nowFn = params.now ?? Date.now;
  const currentCap = () => resolveNodeProcessStreamLimit(params.nodeId, params.cap);
  const computerName = params.computerName?.trim() || params.nodeId;
  const pollMs = Math.max(10, params.pollMs ?? DEFAULT_STREAM_QUEUE_POLL_MS);
  const reservationTtlMs = params.reservationTtlMs ?? DEFAULT_STREAM_RESERVATION_MS;
  let reclaimed = params.alreadyReclaimed === true;

  if (params.signal?.aborted) {
    return { granted: false, reason: "aborted", message: "ACP operation aborted." };
  }
  if (!params.connected()) {
    return {
      granted: false,
      reason: "disconnected",
      message: `${computerName} disconnected while waiting for a stream slot.`,
    };
  }
  if (!params.forceQueue) {
    const existingReservation = pruneExpiredReservations(params.nodeId, nowFn())?.get(params.owner);
    if (existingReservation) {
      return { granted: true, waited: false, reclaimed: reclaimed || existingReservation.reclaimed };
    }
  }

  // Synchronous fast path only when the queue is empty and a slot is already free (never races an async reclaim).
  const queueBefore = slotState.fifoQueues.get(params.nodeId) ?? [];
  if (
    !params.forceQueue &&
    queueBefore.length === 0 &&
    effectiveOccupiedSlots(params.nodeId, params.owner, nowFn()) < currentCap()
  ) {
    reserveNodeProcessStreamSlot(params.nodeId, params.owner, nowFn(), reservationTtlMs, reclaimed);
    return { granted: true, waited: false, reclaimed };
  }

  const deadlineAt = nowFn() + Math.max(0, params.waitMs);
  let wakeCurrent = () => {};
  let pendingWake = false;
  const entry: StreamSlotQueueEntry = {
    id: randomUUID(),
    nodeId: params.nodeId,
    owner: params.owner,
    wake: () => {
      pendingWake = true;
      wakeCurrent();
    },
  };
  let queue = slotState.fifoQueues.get(params.nodeId);
  if (!queue) {
    queue = [];
    slotState.fifoQueues.set(params.nodeId, queue);
  }
  queue.push(entry);

  const leaveQueue = () => {
    const current = slotState.fifoQueues.get(params.nodeId);
    if (!current) {
      return;
    }
    const idx = current.indexOf(entry);
    if (idx >= 0) {
      current.splice(idx, 1);
    }
    if (current.length === 0) {
      slotState.fifoQueues.delete(params.nodeId);
    } else {
      for (const remaining of Array.from(current)) {
        remaining.wake();
      }
    }
  };

  let lastMessage: string | undefined;
  const emitWaiting = async () => {
    const cap = currentCap();
    const current = slotState.fifoQueues.get(params.nodeId) ?? [];
    const idx = current.indexOf(entry);
    const ahead = idx >= 0 ? idx : 0;
    const position = ahead + 1;
    const held = Math.min(cap, effectiveOccupiedSlots(params.nodeId, params.owner, nowFn()));
    const message = formatStreamSlotWaitMessage({ computerName, held, cap, ahead });
    if (message === lastMessage) {
      return;
    }
    lastMessage = message;
    await params.onWaiting?.({
      nodeId: params.nodeId,
      computerName,
      cap,
      held,
      position,
      ahead,
      message,
    });
  };

  const unsubNodeWake = subscribeNodeQueueWaiter(params.nodeId, () => entry.wake());
  let forceQueueProbedOnce = false;
  let announcedWaiting = false;
  try {
    for (;;) {
      pendingWake = false;
      if (params.signal?.aborted) {
        return { granted: false, reason: "aborted", message: "ACP operation aborted." };
      }
      if (!params.connected()) {
        return {
          granted: false,
          reason: "disconnected",
          message: `${computerName} disconnected while waiting for a stream slot.`,
        };
      }
      const current = slotState.fifoQueues.get(params.nodeId) ?? [];
      const isHead = current[0] === entry;
      if (isHead) {
        if (!params.forceQueue && effectiveOccupiedSlots(params.nodeId, params.owner, nowFn()) < currentCap()) {
          reserveNodeProcessStreamSlot(params.nodeId, params.owner, nowFn(), reservationTtlMs, reclaimed);
          leaveQueue();
          if (announcedWaiting) {
            await params.onGranted?.();
          }
          return { granted: true, waited: announcedWaiting, reclaimed };
        }
        if (!reclaimed && (await tryReclaimIdleStreamForQueue(params.nodeId, params.owner))) {
          reclaimed = true;
          if (params.signal?.aborted) {
            return { granted: false, reason: "aborted", message: "ACP operation aborted." };
          }
          if (!params.connected()) {
            return {
              granted: false,
              reason: "disconnected",
              message: `${computerName} disconnected while waiting for a stream slot.`,
            };
          }
          if (params.forceQueue || effectiveOccupiedSlots(params.nodeId, params.owner, nowFn()) < currentCap()) {
            reserveNodeProcessStreamSlot(params.nodeId, params.owner, nowFn(), reservationTtlMs, true);
            leaveQueue();
            if (announcedWaiting) {
              await params.onGranted?.();
            }
            return { granted: true, waited: announcedWaiting, reclaimed: true };
          }
        }
        if (params.forceQueue && forceQueueProbedOnce) {
          if (params.signal?.aborted) {
            return { granted: false, reason: "aborted", message: "ACP operation aborted." };
          }
          if (!params.connected()) {
            return {
              granted: false,
              reason: "disconnected",
              message: `${computerName} disconnected while waiting for a stream slot.`,
            };
          }
          reserveNodeProcessStreamSlot(params.nodeId, params.owner, nowFn(), reservationTtlMs, reclaimed);
          leaveQueue();
          if (announcedWaiting) {
            await params.onGranted?.();
          }
          return { granted: true, waited: announcedWaiting, reclaimed };
        }
      }
      announcedWaiting = true;
      await emitWaiting();
      if (params.signal?.aborted) {
        return { granted: false, reason: "aborted", message: "ACP operation aborted." };
      }
      if (!params.connected()) {
        return {
          granted: false,
          reason: "disconnected",
          message: `${computerName} disconnected while waiting for a stream slot.`,
        };
      }
      const remaining = deadlineAt - nowFn();
      if (remaining <= 0) {
        const cap = currentCap();
        const slots = nodeProcessStreamSlotsFor(params.nodeId);
        return {
          granted: false,
          reason: "timeout",
          message: `Timed out waiting for a process stream slot on ${computerName} (${cap}/${cap} streams in use). ${describeSlotHolders(slots.owners, slots.unnamed)}`,
        };
      }
      if (pendingWake) {
        continue;
      }
      const sleepMs = Math.min(remaining, pollMs);
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) {
            return;
          }
          settled = true;
          wakeCurrent = () => {};
          clearTimeout(timer);
          params.signal?.removeEventListener("abort", done);
          resolve();
        };
        wakeCurrent = done;
        const timer = setTimeout(done, sleepMs);
        timer.unref?.();
        if (params.signal) {
          if (params.signal.aborted) {
            done();
            return;
          }
          params.signal.addEventListener("abort", done, { once: true });
        }
        if (pendingWake) {
          done();
        }
      });
      if (params.forceQueue && isHead) {
        forceQueueProbedOnce = true;
      }
    }
  } finally {
    unsubNodeWake();
    leaveQueue();
  }
}

/** Register a stream id before it is opened; returns the release. */
export function registerNodeProcessStream(streamId: string, listener: NodeProcessStreamListener): () => void {
  if (!SIDEKICK_PROCESS_STREAM_ID_PATTERN.test(streamId)) {
    throw new Error("a process stream id is 1 to 64 letters, digits, - and _");
  }
  if (entries.has(streamId)) {
    throw new Error("a process stream by that id is already registered");
  }
  if (listener.holder?.owner) {
    const reserved = slotState.reservations.get(listener.nodeId);
    if (reserved?.delete(listener.holder.owner) && reserved.size === 0) {
      slotState.reservations.delete(listener.nodeId);
    }
  }
  const entry: Entry = { listener, lastSeq: 0 };
  entries.set(streamId, entry);
  return () => {
    if (entries.get(streamId) === entry) {
      entries.delete(streamId);
    }
  };
}

export type NodeProcessStreamDelivery = "delivered" | "unknown";

const MAX_ENCODED_CHUNK = Math.ceil(SIDEKICK_PROCESS_STREAM_MAX_CHUNK_BYTES / 3) * 4 + 4;

/** The most a relay connection's number may be: the companion's u32. */
const MAX_RELAY_CONN = 0xffff_ffff;

/** A relay event's connection and bytes (null for its end), or undefined for one the contract does not allow. */
function readRelayEvent(payload: Record<string, unknown>): { conn: number; data: Uint8Array | null } | undefined {
  const { conn, data, closed } = payload;
  if (typeof conn !== "number" || !Number.isSafeInteger(conn) || conn < 1 || conn > MAX_RELAY_CONN) {
    return undefined;
  }
  if (closed === true && data === undefined) {
    return { conn, data: null };
  }
  if (closed !== undefined || typeof data !== "string" || data.length > MAX_ENCODED_CHUNK) {
    return undefined;
  }
  return { conn, data: Buffer.from(data, "base64") };
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * One process stream event from `nodeId`. `unknown` says this gateway holds no
 * such stream for that computer, and the companion ends it on hearing so.
 */
export async function deliverNodeProcessStreamEvent(
  nodeId: string,
  event: string,
  payload: Record<string, unknown>,
): Promise<NodeProcessStreamDelivery> {
  const streamId = typeof payload.streamId === "string" ? payload.streamId : "";
  const entry = entries.get(streamId);
  if (!entry || entry.listener.nodeId !== nodeId) {
    return "unknown";
  }
  const seq = payload.seq;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
    return "unknown";
  }
  if (seq === entry.lastSeq && entry.held) {
    // Sent again while it is held: answered when it is, not before.
    await entry.held;
    return "delivered";
  }
  if (seq <= entry.lastSeq) {
    // Sent again after a drop lost its answer: it is here already.
    return "delivered";
  }
  if (entry.held) {
    entries.delete(streamId);
    withoutPluginRuntimeGatewayRequestScope(() =>
      entry.listener.onBroken("an event arrived while the one before it was still held"),
    );
    return "unknown";
  }
  if (seq !== entry.lastSeq + 1) {
    entries.delete(streamId);
    withoutPluginRuntimeGatewayRequestScope(() =>
      entry.listener.onBroken(`event ${seq} arrived after ${entry.lastSeq}`),
    );
    return "unknown";
  }
  if (event === SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT) {
    const data = typeof payload.data === "string" ? payload.data : undefined;
    if (data === undefined || data.length > MAX_ENCODED_CHUNK) {
      entries.delete(streamId);
      withoutPluginRuntimeGatewayRequestScope(() =>
        entry.listener.onBroken("an output event the contract does not allow"),
      );
      return "unknown";
    }
    entry.lastSeq = seq;
    // Process-stream bytes arrive over the node's WS connection, but stream
    // listeners (ACP turns, MCP-over-ACP, stdio-bridge relays) run under their
    // own session credentials and must never inherit role: "node" (T-1211).
    const delivering = withoutPluginRuntimeGatewayRequestScope(() =>
      entry.listener.onOutput(payload.stream === "stderr" ? "stderr" : "stdout", Buffer.from(data, "base64")),
    );
    if (delivering) {
      const held = delivering.finally(() => {
        if (entry.held === held) {
          entry.held = undefined;
        }
      });
      entry.held = held;
      await held;
    }
    return "delivered";
  }
  if (event === SIDEKICK_PROCESS_STREAM_RELAY_EVENT) {
    const relay = readRelayEvent(payload);
    if (!relay || !entry.listener.onRelay) {
      entries.delete(streamId);
      withoutPluginRuntimeGatewayRequestScope(() =>
        entry.listener.onBroken("a relay event the contract does not allow"),
      );
      return "unknown";
    }
    entry.lastSeq = seq;
    const onRelay = entry.listener.onRelay;
    withoutPluginRuntimeGatewayRequestScope(() => onRelay(relay.conn, relay.data));
    return "delivered";
  }
  if (event === SIDEKICK_PROCESS_STREAM_EXIT_EVENT) {
    entry.lastSeq = seq;
    entries.delete(streamId);
    withoutPluginRuntimeGatewayRequestScope(() =>
      entry.listener.onExit({
        exitCode: finiteOrNull(payload.exitCode),
        signal: finiteOrNull(payload.signal),
        // Only a reason the contract names reaches a log or a caller.
        reason: (SIDEKICK_PROCESS_STREAM_END_REASONS as readonly unknown[]).includes(payload.reason)
          ? (payload.reason as string)
          : "unknown",
      }),
    );
    return "delivered";
  }
  return "unknown";
}

/** What one computer's registered streams are held by, for a refusal and the status. */
export type NodeProcessStreamSlots = {
  nodeId: string;
  /** The computer's name, from a holder that knows it. */
  name?: string;
  count: number;
  /** The holders' owners, oldest stream first; a stream with no holder is counted in `unnamed`. */
  owners: string[];
  unnamed: number;
};

/** Every computer's registered streams, by computer: the gateway's own count, not Sidekick's. */
export function nodeProcessStreamSlots(): NodeProcessStreamSlots[] {
  const byNode = new Map<string, NodeProcessStreamSlots>();
  for (const entry of entries.values()) {
    const { nodeId, holder } = entry.listener;
    let slots = byNode.get(nodeId);
    if (!slots) {
      slots = { nodeId, count: 0, owners: [], unnamed: 0 };
      byNode.set(nodeId, slots);
    }
    slots.count += 1;
    if (holder?.computer && !slots.name) {
      slots.name = holder.computer;
    }
    if (holder?.owner) {
      slots.owners.push(holder.owner);
    } else {
      slots.unnamed += 1;
    }
  }
  return [...byNode.values()];
}

/**
 * The status line's account of paired computers' process streams: per computer, how many this gateway holds and for
 * whom. Empty when it holds none. Uses each computer's resolved per-node stream limit (observed refusal, advertised
 * cap, or default 16).
 */
export function describeNodeProcessStreamSlots(
  slots: readonly NodeProcessStreamSlots[],
  limitForNode?: (nodeId: string) => number | undefined,
): string {
  if (slots.length === 0) {
    return "";
  }
  const parts = slots.map((one) => {
    const holders = [...one.owners, ...(one.unnamed > 0 ? [`${one.unnamed} with no session named`] : [])];
    const limit = resolveNodeProcessStreamLimit(one.nodeId, limitForNode?.(one.nodeId));
    return `${one.name ?? one.nodeId}: ${one.count} of ${limit} (${holders.join(", ")})`;
  });
  return ` Process streams on paired computers: ${parts.join("; ")}.`;
}

/** One computer's registered streams; none registered answers a zero count. */
export function nodeProcessStreamSlotsFor(nodeId: string): NodeProcessStreamSlots {
  return (
    nodeProcessStreamSlots().find((slots) => slots.nodeId === nodeId) ?? { nodeId, count: 0, owners: [], unnamed: 0 }
  );
}

/**
 * The stream on `nodeId` to reclaim for an open that hit the cap: of those whose holder can be let go and is idle
 * now, the one idle longest. Never `exceptStreamId` (the open asking), nor one whose owner is `exceptOwner`.
 */
export function reclaimableNodeProcessStream(params: {
  nodeId: string;
  exceptStreamId: string;
  exceptOwner?: string;
}):
  | { streamId: string; holder: NodeProcessStreamHolder & { reclaim: () => Promise<void> }; idleSince: number }
  | undefined {
  let best: ReturnType<typeof reclaimableNodeProcessStream>;
  for (const [streamId, entry] of entries) {
    const { nodeId, holder } = entry.listener;
    if (nodeId !== params.nodeId || streamId === params.exceptStreamId || !holder?.reclaim || !holder.idleSince) {
      continue;
    }
    if (params.exceptOwner !== undefined && holder.owner === params.exceptOwner) {
      continue;
    }
    const idleSince = holder.idleSince();
    if (idleSince === undefined) {
      continue;
    }
    if (!best || idleSince < best.idleSince) {
      best = { streamId, holder: { ...holder, reclaim: holder.reclaim }, idleSince };
    }
  }
  return best;
}

/** A stream as a log line names it: never its id, which is the handle that drives it. */
export function processStreamLogTag(streamId: string): string {
  return createHash("sha256").update(streamId).digest("hex").slice(0, 10);
}

/**
 * Ends every stream still registered, all at once, each given at most `budgetMs`: the gateway's close calls it before
 * it closes the node connections, since a kill sent after them cannot reach the computer and its process would run on
 * until Sidekick's lease ends it. A stop that fails or overruns is logged once, by stream, and the rest carry on.
 * Never rejects. Answers how many it asked.
 */
export async function endAllNodeProcessStreams(params: { budgetMs: number }): Promise<number> {
  const stops = [...entries.entries()].flatMap(([streamId, entry]) =>
    entry.listener.stop ? [{ streamId, nodeId: entry.listener.nodeId, stop: entry.listener.stop }] : [],
  );
  await Promise.all(
    stops.map(async ({ streamId, nodeId, stop }) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        Promise.resolve()
          .then(stop)
          .then(
            () => "done" as const,
            (error: unknown) => {
              streamLog.warn(
                `process stream stop failed at close node=${nodeId} stream=${processStreamLogTag(streamId)} error=${JSON.stringify(String(error))}`,
              );
              return "failed" as const;
            },
          ),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), params.budgetMs);
        }),
      ]);
      clearTimeout(timer);
      if (outcome === "timeout") {
        streamLog.warn(
          `process stream stop still running at close after ${params.budgetMs} ms node=${nodeId} stream=${processStreamLogTag(streamId)}`,
        );
      }
    }),
  );
  return stops.length;
}

/** How many streams are registered now, for a status line and tests. */
export function nodeProcessStreamCount(): number {
  return entries.size;
}

/**
 * How many streams the gateway currently tracks as registered for `nodeId`.
 * This is a gateway-tracked diagnostic count, not authoritative Sidekick occupancy.
 */
export function nodeProcessStreamCountForNode(nodeId: string): number {
  let count = 0;
  for (const entry of entries.values()) {
    if (entry.listener.nodeId === nodeId) {
      count += 1;
    }
  }
  return count;
}

export function resetNodeProcessStreamsForTests(): void {
  entries.clear();
  slotState.waiters.clear();
  slotState.queueWaiters.clear();
  slotState.generation.clear();
  slotState.fifoQueues.clear();
  slotState.reservations.clear();
  slotState.observedLimits?.clear();
}
