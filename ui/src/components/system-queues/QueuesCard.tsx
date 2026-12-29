import { Layers } from "lucide-react";
import type { ReactNode } from "react";
import { EmptyState } from "@/components/EmptyState";
import { SubSection } from "@/components/system-resources/SubSection";
import { cn } from "@/lib/utils";
import {
  blockRows,
  fanoutRows,
  laneRows,
  methodRows,
  queueRows,
  reportedWindow,
  turnsBusy,
  turnsFillPercent,
  turnsLine,
  turnsModeLabel,
  type QueuesStaleReason,
  type SystemQueuesStatus,
  type TurnsStatus,
} from "@/monitors/system-queues";
import { MetricsTable } from "./MetricsTable";
import {
  BLOCK_COLUMNS,
  FANOUT_COLUMNS,
  LANE_COLUMNS,
  METHOD_COLUMNS,
  QUEUE_COLUMNS,
} from "./queue-columns";

/**
 * The body of the Resources page's Queues section: turns against the one turn
 * limit (newer runtimes), the runtime's central queues, the websocket's busiest methods and broadcasts, the busy command
 * lanes and the latest event-loop blocks, from `system.queues.status`.
 * Read-only. The page draws the section and its header and owns the poll
 * (`useSystemQueues`); this draws whatever reading it is given.
 */
export function QueuesCard({
  status,
  error,
  stale = null,
  receivedAtMs = null,
  className,
}: {
  status: SystemQueuesStatus | null;
  error: string | null;
  /** The reading on screen predates the connection now in place (`useSystemQueues`). */
  stale?: QueuesStaleReason | null;
  /** When the reading on screen arrived, for the stale caption. */
  receivedAtMs?: number | null;
  className?: string;
}) {
  if (!status) {
    return (
      <p data-queues-card className={cn("text-sm text-muted-foreground", className)}>
        {error ? `Could not read the queues: ${error}` : "Waiting for the first reading…"}
      </p>
    );
  }

  const { kind, window } = reportedWindow(status);
  const windowCaption = kind === "last" ? "last minute" : "this minute so far";
  const queues = queueRows(status);
  const methods = methodRows(window);
  const events = fanoutRows(window);
  const lanes = laneRows(status);
  const blocks = blockRows(status);
  const connections = status.current.ws.connectionCount;

  const staleText = stale ? staleCaption(stale, receivedAtMs ?? status.nowMs) : null;

  const turns = status.turns;
  if (!turnsBusy(turns) && queues.length + methods.length + events.length + lanes.length + blocks.length === 0) {
    return (
      <div data-queues-card className={className}>
        <EmptyState
          icon={Layers}
          title="Nothing is queued"
          description={
            staleText
              ? `As of the ${staleText}.`
              : "No queue is holding or moving anything, no command lane is busy and the event loop has not stalled."
          }
        />
      </div>
    );
  }

  // A stale or failed reading stays on screen and says so in the caption's
  // place, rather than a notice that would push every table down. Stale wins:
  // an error from a dead connection says less than "disconnected".
  const notCurrent = staleText ? (
    <Caption tone="warn" title={staleText}>
      {staleText}
    </Caption>
  ) : error ? (
    <Caption tone="danger" title={error}>
      Not refreshed: {error}
    </Caption>
  ) : null;

  return (
    <div data-queues-card className={cn("space-y-8", className)}>
      {turns ? (
        <SubSection title="Turns" actions={<Caption>mode: {turnsModeLabel(turns)}</Caption>}>
          <p data-queues-turns className="border-t border-border pt-2 text-sm tabular-nums text-foreground">
            {turnsLine(turns)}
          </p>
          <TurnsFill turns={turns} />
        </SubSection>
      ) : null}

      <SubSection title="Queues" actions={notCurrent ?? <Caption>{windowCaption}</Caption>}>
        {queues.length > 0 ? (
          <MetricsTable
            caption={`Queues, ${windowCaption}`}
            columns={QUEUE_COLUMNS}
            rows={queues}
            rowKey={(q) => q.name}
            minWidthClass="min-w-[720px]"
          />
        ) : (
          <Quiet>No queue held or moved anything {kind === "last" ? "in the last minute" : "this minute"}.</Quiet>
        )}
      </SubSection>

      <SubSection
        title="Websocket"
        actions={
          <Caption>
            {windowCaption} · {connections} {connections === 1 ? "connection" : "connections"}
          </Caption>
        }
      >
        {methods.length > 0 ? (
          <MetricsTable
            caption={`Busiest websocket methods, ${windowCaption}`}
            columns={METHOD_COLUMNS}
            rows={methods}
            rowKey={(m) => m.method}
            minWidthClass="min-w-[720px]"
          />
        ) : (
          <Quiet>No websocket requests {kind === "last" ? "in the last minute" : "this minute"}.</Quiet>
        )}
      </SubSection>

      <SubSection title="Fan-out" actions={<Caption>{windowCaption}</Caption>}>
        {events.length > 0 ? (
          <MetricsTable
            caption={`Broadcast events, ${windowCaption}`}
            columns={FANOUT_COLUMNS}
            rows={events}
            rowKey={(e) => e.event}
            minWidthClass="min-w-[860px]"
          />
        ) : (
          <Quiet>No events were broadcast {kind === "last" ? "in the last minute" : "this minute"}.</Quiet>
        )}
      </SubSection>

      <SubSection title="Busy lanes" actions={<Caption>now</Caption>}>
        {lanes.length > 0 ? (
          <MetricsTable
            caption="Busy command lanes"
            columns={LANE_COLUMNS}
            rows={lanes}
            rowKey={(l) => l.lane}
            minWidthClass="min-w-[740px]"
          />
        ) : (
          <Quiet>No command lane is busy.</Quiet>
        )}
      </SubSection>

      <SubSection title="Event-loop blocks" actions={<Caption>latest first</Caption>}>
        {blocks.length > 0 ? (
          <MetricsTable
            caption="Latest event-loop blocks"
            columns={BLOCK_COLUMNS}
            rows={blocks}
            rowKey={(b) => `${b.endedAtMs}:${b.lagMs}`}
            minWidthClass="min-w-[480px]"
          />
        ) : (
          <Quiet>The event loop has not stalled since the runtime started.</Quiet>
        )}
      </SubSection>
    </div>
  );
}

/** "last reading 10:41, disconnected". */
function staleCaption(reason: QueuesStaleReason, atMs: number): string {
  const at = new Date(atMs).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return `last reading ${at}, ${reason === "disconnected" ? "disconnected" : "reconnected, refreshing"}`;
}

/**
 * The line at the right of a table's heading. It may be cut (an error can be
 * long), so it keeps a little room at its end: a cut box clips at its padding
 * edge, and with none the last glyph's ink was shaved where it met the edge.
 */
function Caption({
  children,
  tone,
  title,
}: {
  children: ReactNode;
  tone?: "danger" | "warn";
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        "min-w-0 max-w-[60%] truncate pr-1 text-[11px] tabular-nums",
        tone === "danger"
          ? "text-destructive"
          : tone === "warn"
            ? "text-[hsl(var(--tone-warning-fg))]"
            : "text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

/** One table's empty line: the card as a whole has its EmptyState, a quiet table only says so. */
function Quiet({ children }: { children: ReactNode }) {
  return <p className="border-t border-border py-2 text-sm text-muted-foreground">{children}</p>;
}

/** A thin fill bar under the Turns line, as on the resource cards: amber once the limit is full. */
function TurnsFill({ turns }: { turns: TurnsStatus }) {
  const percent = turnsFillPercent(turns);
  if (percent === null) return null;
  return (
    <div
      data-queues-turns-fill
      role="meter"
      aria-label="Turns running against the turn limit"
      aria-valuemin={0}
      aria-valuemax={turns.limit ?? 0}
      aria-valuenow={turns.executing.total}
      className="mt-2 mb-2 h-1.5 w-full overflow-hidden rounded-full bg-muted"
    >
      <div
        className={cn("h-full rounded-full", percent >= 100 ? "bg-[hsl(var(--status-warn))]" : "bg-primary")}
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}
