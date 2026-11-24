import { formatLatencyMs } from "@/lib/latency";
import type {
  CommandLaneSnapshot,
  LoopBlock,
  QueueRow,
  WindowSummary,
  WsEventWindow,
  WsMethodWindow,
} from "@/monitors/system-queues";
import type { MetricsColumn } from "./MetricsTable";

/** A percentile of an empty window is not zero, it is nothing measured. */
function timing(summary: WindowSummary, pick: "p50" | "p90" | "max"): string {
  return summary.count === 0 ? "—" : formatLatencyMs(summary[pick]);
}

function count(summary: WindowSummary, pick: "p50" | "p90" | "max"): string {
  return summary.count === 0 ? "—" : String(Math.round(summary[pick]));
}

function clock(atMs: number): string {
  return new Date(atMs).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export const QUEUE_COLUMNS: MetricsColumn<QueueRow>[] = [
  { header: "Queue", primary: true, cell: (q) => q.name, title: (q) => q.name },
  { header: "Now", width: "w-16", align: "right", strong: true, cell: (q) => q.depthNow },
  { header: "Deepest", width: "w-24", align: "right", cell: (q) => q.depthMax },
  { header: "Wait p50", width: "w-24", align: "right", cell: (q) => timing(q.waitMs, "p50") },
  { header: "Wait p90", width: "w-24", align: "right", strong: true, cell: (q) => timing(q.waitMs, "p90") },
  { header: "Wait max", width: "w-24", align: "right", cell: (q) => timing(q.waitMs, "max") },
  { header: "Run p90", width: "w-24", align: "right", cell: (q) => timing(q.runMs, "p90") },
];

export const METHOD_COLUMNS: MetricsColumn<WsMethodWindow>[] = [
  { header: "Method", primary: true, cell: (m) => m.method, title: (m) => m.method },
  { header: "Calls", width: "w-20", align: "right", strong: true, cell: (m) => m.handlerMs.count },
  { header: "Handler p90", width: "w-32", align: "right", strong: true, cell: (m) => timing(m.handlerMs, "p90") },
  { header: "Handler max", width: "w-32", align: "right", cell: (m) => timing(m.handlerMs, "max") },
  { header: "Send p90", width: "w-24", align: "right", cell: (m) => timing(m.sendMs, "p90") },
  // Sampled one send in 32 per connection, so a quiet method often has none.
  { header: "Flush p90", width: "w-24", align: "right", cell: (m) => timing(m.flushMs, "p90") },
];

export const FANOUT_COLUMNS: MetricsColumn<WsEventWindow>[] = [
  { header: "Event", primary: true, cell: (e) => e.event, title: (e) => e.event },
  { header: "Events", width: "w-20", align: "right", strong: true, cell: (e) => e.recipients.count },
  { header: "Recipients p50", width: "w-36", align: "right", cell: (e) => count(e.recipients, "p50") },
  { header: "Recipients max", width: "w-36", align: "right", cell: (e) => count(e.recipients, "max") },
  { header: "Cost p90", width: "w-24", align: "right", strong: true, cell: (e) => timing(e.costMs, "p90") },
  { header: "Dropped", width: "w-24", align: "right", cell: (e) => e.dropped },
  { header: "Slow closes", width: "w-32", align: "right", cell: (e) => e.slowClosed },
];

export const LANE_COLUMNS: MetricsColumn<CommandLaneSnapshot>[] = [
  { header: "Lane", primary: true, cell: (l) => l.lane, title: (l) => l.lane },
  {
    header: "Active",
    width: "w-20",
    align: "right",
    strong: true,
    cell: (l) => `${l.active}/${l.maxConcurrent}`,
  },
  { header: "Queued", width: "w-20", align: "right", strong: true, cell: (l) => l.queued },
  {
    header: "Oldest wait",
    width: "w-32",
    align: "right",
    cell: (l) => (l.queued > 0 ? formatLatencyMs(l.oldestWaitMs) : "—"),
  },
  {
    header: "Held by",
    width: "w-48",
    cell: (l) => l.holders[0]?.source ?? "—",
    title: (l) => l.holders[0]?.source ?? "",
  },
  {
    header: "Held for",
    width: "w-24",
    align: "right",
    cell: (l) => (l.holders[0] ? formatLatencyMs(l.holders[0].heldMs) : "—"),
  },
];

export const BLOCK_COLUMNS: MetricsColumn<LoopBlock>[] = [
  { header: "Time", width: "w-28", strong: true, cell: (b) => clock(b.endedAtMs) },
  { header: "Lag", width: "w-20", align: "right", strong: true, cell: (b) => formatLatencyMs(b.lagMs) },
  // The monitor's clauses can run long; the cell is cut and the title holds all of it.
  { header: "Suspect", cell: (b) => b.suspect || "—", title: (b) => b.suspect },
];
