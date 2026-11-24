import type { TurnLimitMode } from "@/lib/turn-limit";

// ---------------------------------------------------------------------------
// Types (mirror the runtime wire shapes -- the UI redeclares, no shared
// package). Canonical sources: runtime/src/infra/window-sampler.ts
// (WindowSummary), runtime/src/infra/queue-metrics.ts (QueueWindow),
// runtime/src/infra/ws-metrics.ts (WsWindows), runtime/src/infra/
// queue-metrics-report.ts (ClosedWindow, RecordedLoopBlock),
// runtime/src/process/command-queue.ts (CommandLaneSnapshot) and
// runtime/src/gateway/server-methods/system-queues.ts (the payload, its `turns` block
// included).
// ---------------------------------------------------------------------------

/** One number's distribution over a window, in ms (counts for fan-out recipients). */
export interface WindowSummary {
  count: number;
  p50: number;
  p90: number;
  max: number;
  mean: number;
}

export interface QueueWindow {
  name: string;
  /** Items waiting at the moment the window was read (or closed). */
  depth: number;
  /** Deepest the queue was in the window. */
  depthMax: number;
  enqueued: number;
  started: number;
  finished: number;
  dropped: number;
  waitMs: WindowSummary;
  runMs: WindowSummary;
}

export interface WsMethodWindow {
  method: string;
  errors: number;
  handlerMs: WindowSummary;
  sendMs: WindowSummary;
  /** Sampled: one send in 32 per connection. */
  flushMs: WindowSummary;
}

export interface WsEventWindow {
  event: string;
  dropped: number;
  slowClosed: number;
  /** Recipients per event: a count, not a time. `count` is the number of events. */
  recipients: WindowSummary;
  costMs: WindowSummary;
}

export interface WsConnectionWindow {
  connId: string;
  client: string;
  msgsOut: number;
  bytesOut: number;
  bufferedHigh: number;
}

export interface WsWindows {
  methods: WsMethodWindow[];
  events: WsEventWindow[];
  /** Deepest backlog first, at most ten. */
  connections: WsConnectionWindow[];
  connectionCount: number;
  /** Slow calls past the runtime's log-line budget. Newer runtimes only. */
  slowCallsSuppressed?: number;
}

export interface QueuesWindow {
  startedAtMs: number;
  queues: QueueWindow[];
  ws: WsWindows;
}

export interface ClosedQueuesWindow extends QueuesWindow {
  endedAtMs: number;
  /** The busy lanes as the window closed. Newer runtimes only; the card shows the live lanes. */
  lanes?: CommandLaneSnapshot[];
}

export interface CommandLaneSnapshot {
  lane: string;
  queued: number;
  active: number;
  maxConcurrent: number;
  /** Age of the longest-waiting queued task; 0 when nothing waits. */
  oldestWaitMs: number;
  /** Longest running first. */
  holders: Array<{ source: string; heldMs: number }>;
  /** At most five, in queue order. */
  waiters: Array<{ source: string; waitedMs: number }>;
}

export interface LoopBlock {
  endedAtMs: number;
  lagMs: number;
  suspect: string;
}

/**
 * The one turn limit, live (`agents.defaults.maxConcurrentTurns` and `turnLimitMode`): turns running against it and
 * turns waiting, the operator's own among them once the runtime marks them (#224b), since those go first.
 */
export interface TurnsStatus {
  mode: TurnLimitMode;
  /** Null when no limit binds (lanes mode with none set). */
  limit: number | null;
  /** Slots kept for operator messages under the one limit (0 until #224b). Optional for older runtimes. */
  reservedOperator?: number;
  reservedInteractive?: number;
  executing: { total: number; interactive: number; background: number };
  waiting: { total: number; operator: number; interactive: number; background: number };
  /** executing.total / limit: 0 to 1, past 1 while a lowered limit drains; null with no limit. */
  full: number | null;
  /** Hold keys. */
  holds: string[];
}

export interface SystemQueuesStatus {
  nowMs: number;
  windowMs: number;
  current: QueuesWindow;
  last: ClosedQueuesWindow | null;
  lanes: CommandLaneSnapshot[];
  blocks: LoopBlock[];
  /** Newer runtimes only. */
  turns?: TurnsStatus;
}

export const SYSTEM_QUEUES_METHOD = "system.queues.status";

/**
 * Why the reading on screen is not current: the connection is down, or it came
 * back and no reading has arrived since (`useSystemQueues`).
 */
export type QueuesStaleReason = "disconnected" | "reconnected";

/** Rows the websocket and fan-out tables keep, chosen by count. */
export const WS_ROWS_SHOWN = 10;
/** Event-loop blocks shown, newest first. */
export const BLOCKS_SHOWN = 5;

// ---------------------------------------------------------------------------
// What the card shows. Pure, so the order rules are testable without a DOM.
// Every list comes out in a fixed order (name, or time for blocks) and never
// by a value that changes between polls, so rows stay put under the pointer.
// ---------------------------------------------------------------------------

export type WindowKind = "last" | "current";

/** The last closed minute when there is one, else the minute so far. */
export function reportedWindow(status: SystemQueuesStatus): { kind: WindowKind; window: QueuesWindow } {
  return status.last ? { kind: "last", window: status.last } : { kind: "current", window: status.current };
}

export interface QueueRow {
  name: string;
  /** Live, from the current window: a closed window's depth is its depth when it closed. */
  depthNow: number;
  depthMax: number;
  waitMs: WindowSummary;
  runMs: WindowSummary;
}

function moved(q: QueueWindow): boolean {
  return q.depth > 0 || q.depthMax > 0 || q.enqueued > 0 || q.started > 0 || q.finished > 0 || q.dropped > 0;
}

const EMPTY_SUMMARY: WindowSummary = { count: 0, p50: 0, p90: 0, max: 0, mean: 0 };

const byName = (a: string, b: string) => a.localeCompare(b);

/**
 * Queues that hold something now or moved in the reported window, by name.
 * The row set comes from both windows, because a series born this minute is not
 * in the last one and a queue drained this minute still has last minute's story.
 */
export function queueRows(status: SystemQueuesStatus): QueueRow[] {
  const { window } = reportedWindow(status);
  const reported = new Map(window.queues.map((q) => [q.name, q]));
  const now = new Map(status.current.queues.map((q) => [q.name, q]));
  const names = new Set([...reported.keys(), ...now.keys()]);
  const rows: QueueRow[] = [];
  for (const name of names) {
    const r = reported.get(name);
    const depthNow = now.get(name)?.depth ?? 0;
    if (depthNow === 0 && !(r && moved(r))) continue;
    rows.push({
      name,
      depthNow,
      depthMax: Math.max(r?.depthMax ?? 0, depthNow),
      waitMs: r?.waitMs ?? EMPTY_SUMMARY,
      runMs: r?.runMs ?? EMPTY_SUMMARY,
    });
  }
  return rows.sort((a, b) => byName(a.name, b.name));
}

/** The busiest methods by request count (ties by worst handler time), shown by name. */
export function methodRows(window: QueuesWindow, limit = WS_ROWS_SHOWN): WsMethodWindow[] {
  return window.ws.methods
    .filter((m) => m.handlerMs.count > 0)
    .sort((a, b) => b.handlerMs.count - a.handlerMs.count || b.handlerMs.max - a.handlerMs.max)
    .slice(0, limit)
    .sort((a, b) => byName(a.method, b.method));
}

/** Broadcast events that went out or hit a slow consumer, the busiest kept, shown by name. */
export function fanoutRows(window: QueuesWindow, limit = WS_ROWS_SHOWN): WsEventWindow[] {
  return window.ws.events
    .filter((e) => e.recipients.count > 0 || e.dropped > 0 || e.slowClosed > 0)
    .sort((a, b) => b.recipients.count - a.recipients.count || b.costMs.max - a.costMs.max)
    .slice(0, limit)
    .sort((a, b) => byName(a.event, b.event));
}

/** Busy lanes by name (the runtime already sends them so; sorted again so the card never depends on it). */
export function laneRows(status: SystemQueuesStatus): CommandLaneSnapshot[] {
  return [...status.lanes].sort((a, b) => byName(a.lane, b.lane));
}

/** The latest blocks, newest first. */
export function blockRows(status: SystemQueuesStatus, limit = BLOCKS_SHOWN): LoopBlock[] {
  return [...status.blocks].sort((a, b) => b.endedAtMs - a.endedAtMs).slice(0, limit);
}

/** "Turns: 12/16, 3 waiting (1 operator)"; with no limit, "Turns: 12 running, …". */
export function turnsLine(turns: TurnsStatus): string {
  const running = turns.limit === null ? `${turns.executing.total} running` : `${turns.executing.total}/${turns.limit}`;
  const operator = turns.waiting.operator > 0 ? ` (${turns.waiting.operator} operator)` : "";
  return `Turns: ${running}, ${turns.waiting.total} waiting${operator}`;
}

/** How full the limit is, 0 to 100, for the line's fill bar; null with no limit. */
export function turnsFillPercent(turns: TurnsStatus): number | null {
  if (turns.limit === null || turns.limit <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((turns.executing.total / turns.limit) * 100)));
}

/** The mode in the operator's words: the one limit, or the older per-lane limits. */
export function turnsModeLabel(turns: TurnsStatus): string {
  return turns.mode === "lanes" ? "lanes" : "one limit";
}

/** Anything running or waiting against the limit, so the card is not empty. */
export function turnsBusy(turns: TurnsStatus | undefined): boolean {
  return !!turns && turns.executing.total + turns.waiting.total > 0;
}
