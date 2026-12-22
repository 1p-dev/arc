/**
 * The once-a-minute summary of the queue and websocket windows, and the recent
 * event-loop blocks with what they named.
 *
 * Driven from the event-loop monitor's existing 200 ms tick rather than a timer
 * of its own: one more timer is one more thing on a cadence that a block could
 * be blamed on, and the tick is already there. On a tick that is not due this
 * costs one subtraction.
 *
 * The lines are info, against the logging skill's default of verbose for
 * anything on a timer, because they are the measurement Frank asked for on
 * 24 Nov 2026 and verbose never reaches the journal. They are bounded: one line
 * per queue and per event type that moved in the minute, the top methods by
 * count, and nothing at all for a quiet minute.
 */

import { type CommandLaneSnapshot, snapshotCommandLanes } from "../process/command-queue.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { type QueueWindow, rollQueueWindows } from "./queue-metrics.js";
import type { WindowSummary } from "./window-sampler.js";
import { rollWsWindows, type WsWindows } from "./ws-metrics.js";

export const QUEUE_REPORT_WINDOW_MS = 60_000;
/** Methods per minute line set, busiest first. */
export const REPORTED_WS_METHODS = 12;
/**
 * Rare operator-triggered mutations that always get a `ws-method-window` line
 * in any minute where they ran (`count > 0`), even if more than
 * `REPORTED_WS_METHODS` busier methods ran in the same minute.
 */
const ALWAYS_REPORT_WS_METHODS = new Set<string>(["providers.connect"]);
/** Blocks kept for `system.queues.status`. */
export const RECENT_BLOCKS_KEPT = 32;

export type RecordedLoopBlock = { endedAtMs: number; lagMs: number; suspect: string };

export type ClosedWindow = {
  startedAtMs: number;
  endedAtMs: number;
  queues: QueueWindow[];
  ws: WsWindows;
  /** The busy lanes as the window closed: who held each and who waited. */
  lanes: CommandLaneSnapshot[];
};

type ReportState = {
  windowStartedAtMs: number;
  last: ClosedWindow | null;
  blocks: RecordedLoopBlock[];
};

const state = resolveGlobalSingleton<ReportState>(Symbol.for("player-one.infra.queue-metrics-report"), () => ({
  windowStartedAtMs: Date.now(),
  last: null,
  blocks: [],
}));

export function currentWindowStartedAtMs(): number {
  return state.windowStartedAtMs;
}

export function lastClosedWindow(): ClosedWindow | null {
  return state.last;
}

/** Keep a block the monitor reported, with the clauses it printed. */
export function recordLoopBlock(block: RecordedLoopBlock): void {
  state.blocks.push(block);
  if (state.blocks.length > RECENT_BLOCKS_KEPT) {
    state.blocks.shift();
  }
}

export function recentLoopBlocks(): RecordedLoopBlock[] {
  return state.blocks.slice();
}

function fmt(s: WindowSummary): string {
  return `p50=${s.p50} p90=${s.p90} max=${s.max}`;
}

/** The lines for one closed window, quiet series left out. Pure, for the test. */
export function formatWindowLines(window: ClosedWindow): string[] {
  const lines: string[] = [];
  for (const q of window.queues) {
    if (q.enqueued === 0 && q.started === 0 && q.finished === 0 && q.dropped === 0 && q.depth === 0) {
      continue;
    }
    lines.push(
      `evt=queue-window queue=${q.name} depth=${q.depth} depthMax=${q.depthMax} enqueued=${q.enqueued} started=${q.started} finished=${q.finished} dropped=${q.dropped} waitMs="${fmt(q.waitMs)}" runMs="${fmt(q.runMs)}"`,
    );
  }
  const activeMethods = window.ws.methods
    .filter((m) => m.handlerMs.count > 0)
    .toSorted((a, b) => b.handlerMs.count - a.handlerMs.count || b.handlerMs.max - a.handlerMs.max);
  const methods = activeMethods.slice(0, REPORTED_WS_METHODS);
  const reportedNames = new Set(methods.map((m) => m.method));
  for (const m of activeMethods) {
    if (ALWAYS_REPORT_WS_METHODS.has(m.method) && !reportedNames.has(m.method)) {
      methods.push(m);
      reportedNames.add(m.method);
    }
  }
  for (const m of methods) {
    lines.push(
      `evt=ws-method-window method=${m.method} count=${m.handlerMs.count} errors=${m.errors} handlerMs="${fmt(m.handlerMs)}" sendMs="${fmt(m.sendMs)}" flushMs="${fmt(m.flushMs)}" flushSamples=${m.flushMs.count}`,
    );
  }
  for (const e of window.ws.events) {
    if (e.recipients.count === 0 && e.dropped === 0 && e.slowClosed === 0) {
      continue;
    }
    lines.push(
      `evt=ws-fanout-window event=${e.event} events=${e.recipients.count} recipients="${fmt(e.recipients)}" costMs="${fmt(e.costMs)}" dropped=${e.dropped} slowClosed=${e.slowClosed}`,
    );
  }
  for (const lane of window.lanes) {
    const holders = lane.holders.map((h) => `${h.source}:${h.heldMs}`).join(",");
    const waiters = lane.waiters.map((w) => `${w.source}:${w.waitedMs}`).join(",");
    lines.push(
      `evt=lane-window lane=${lane.lane} active=${lane.active}/${lane.maxConcurrent} queued=${lane.queued} oldestWaitMs=${lane.oldestWaitMs} holders=${holders || "-"} waiters=${waiters || "-"}`,
    );
  }
  const worst = window.ws.connections[0];
  if (worst && (worst.msgsOut > 0 || worst.bufferedHigh > 0)) {
    lines.push(
      `evt=ws-connections-window connections=${window.ws.connectionCount} worstConn=${worst.connId.slice(0, 8)} client=${worst.client} msgsOut=${worst.msgsOut} bytesOut=${worst.bytesOut} bufferedHigh=${worst.bufferedHigh} slowCallsSuppressed=${window.ws.slowCallsSuppressed}`,
    );
  }
  return lines;
}

/**
 * Close the window when a minute has passed, and log it. Called on every
 * monitor tick; returns the closed window when it rolled, for the test.
 */
export function maybeRollQueueReport(nowMs: number, log: { info: (line: string) => void }): ClosedWindow | null {
  if (nowMs - state.windowStartedAtMs < QUEUE_REPORT_WINDOW_MS) {
    return null;
  }
  // Advance first: if anything below throws, the next tick does not retry the
  // same failing roll, and the following window starts clean.
  const startedAtMs = state.windowStartedAtMs;
  state.windowStartedAtMs = nowMs;
  const closed: ClosedWindow = {
    startedAtMs,
    endedAtMs: nowMs,
    queues: rollQueueWindows(),
    ws: rollWsWindows(),
    lanes: snapshotCommandLanes(20, nowMs),
  };
  state.last = closed;
  for (const line of formatWindowLines(closed)) {
    log.info(`[queues] lvl=info ${line}`);
  }
  return closed;
}

export const __testing = {
  reset(nowMs = Date.now()): void {
    state.windowStartedAtMs = nowMs;
    state.last = null;
    state.blocks = [];
  },
};
