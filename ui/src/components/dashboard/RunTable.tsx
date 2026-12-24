import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  Bot,
  Briefcase,
  CalendarClock,
  Check,
  ChevronRight,
  CircleAlert,
  Loader2,
  Pause,
  Square,
  Workflow,
  X,
  type LucideIcon,
} from "lucide-react";

import { RemoteAgentBadge } from "@/components/agents/RemoteAgentBadge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { cn } from "@/lib/utils";
import type { AgentEntry } from "@/monitors/agents";
import { RUN_TABLE_GRID, RUN_TABLE_HEADER_FILL, RUN_TABLE_ROW_HOVER } from "./run-table-grid";
import { agentDisplayName, type RunBarShape, type RunKind, type RunOutcome, type RunTone, type RunView } from "./run-rows";

/**
 * The one row both dashboard tables draw: what it is, its bar, how long, when,
 * and one action. A table shell holds the column headings; below `md` the row
 * folds to name and time over a full-width bar.
 */

const GRID = RUN_TABLE_GRID;

const KIND: Record<Exclude<RunKind, "agent">, { label: string; icon: LucideIcon; tile: string }> = {
  job: { label: "Job", icon: Briefcase, tile: "bg-[hsl(var(--job)/0.12)] text-[hsl(var(--job))]" },
  flow: { label: "Flow", icon: Workflow, tile: "bg-[hsl(var(--flow)/0.12)] text-[hsl(var(--flow))]" },
  cron: { label: "Scheduled", icon: CalendarClock, tile: "bg-[hsl(var(--cron)/0.12)] text-[hsl(var(--cron))]" },
};

/** The bar's colour by state; the kind's colour stays on the tile. */
const BAR_TONE: Record<RunTone, string> = {
  running: "[--run-bar-tone:var(--status-running)]",
  waiting: "[--run-bar-tone:var(--status-warn)]",
  paused: "[--run-bar-tone:var(--muted-foreground)]",
  queued: "[--run-bar-tone:var(--muted-foreground)]",
  done: "[--run-bar-tone:var(--status-done)]",
  failed: "[--run-bar-tone:var(--tone-danger)]",
  stopped: "[--run-bar-tone:var(--muted-foreground)]",
  skipped: "[--run-bar-tone:var(--muted-foreground)]",
};

const STATUS_TEXT: Record<RunTone, string> = {
  running: "text-foreground",
  waiting: "text-[hsl(var(--tone-warning-fg))]",
  paused: "text-muted-foreground",
  queued: "text-muted-foreground",
  done: "text-[hsl(var(--tone-success-fg))]",
  failed: "text-destructive",
  stopped: "text-muted-foreground",
  skipped: "text-muted-foreground",
};

const STATUS_ICON: Partial<Record<RunTone, LucideIcon>> = {
  waiting: CircleAlert,
  paused: Pause,
  done: Check,
  failed: X,
  stopped: Square,
};

const SEGMENT_TONE: Record<RunOutcome, string> = {
  done: "bg-[hsl(var(--status-done))]",
  failed: "bg-[hsl(var(--tone-danger))]",
  stopped: "bg-muted-foreground/50",
  skipped: "bg-muted-foreground/30",
};

/** A small pulsing blue dot beside the status word for busy work with no known total. */
export function RunBusyDot({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-busy-dot=""
      className={cn(
        "h-1.5 w-1.5 shrink-0 self-center animate-pulse rounded-full [corner-shape:round] bg-[hsl(var(--status-running))] motion-reduce:animate-none",
        className,
      )}
    />
  );
}

export function RunBar({ bar, label, valueText }: { bar: RunBarShape; label: string; valueText: string }) {
  switch (bar.shape) {
    case "fill":
      return (
        <Progress
          value={Math.round(Math.min(1, Math.max(0, bar.fraction)) * 100)}
          aria-label={label}
          aria-valuetext={valueText}
          className="h-1.5 bg-muted [&>div]:bg-[hsl(var(--run-bar-tone))]"
        />
      );
    case "sweep":
      return null;
    case "segments":
      return (
        <div role="img" aria-label={`${label}: ${valueText}`} className="flex h-1.5 gap-0.5">
          {bar.outcomes.map((outcome, index) => (
            <span key={index} className={cn("flex-1 rounded-sm", SEGMENT_TONE[outcome])} />
          ))}
        </div>
      );
    default:
      // overrun, held, queued: a hatched bar in the state's colour, still.
      return (
        <div
          role="progressbar"
          aria-label={label}
          aria-valuetext={valueText}
          className={cn("run-bar-hatch h-1.5 rounded-full", bar.shape === "queued" && "opacity-60")}
        />
      );
  }
}

function KindTile({ kind, agent, agentId }: { kind: RunKind; agent?: AgentEntry; agentId?: string }) {
  if (kind === "agent") {
    if (!agentId) {
      return (
        <span className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-muted text-muted-foreground">
          <Bot aria-hidden className="h-4 w-4" />
        </span>
      );
    }
    const subject = agent ?? { id: agentId };
    return (
      <img
        src={getAgentAvatarUrl(subject)}
        onError={handleAvatarError(subject)}
        alt=""
        className="h-8 w-8 rounded-[10px] object-cover"
      />
    );
  }
  const { icon: Icon, tile } = KIND[kind];
  return (
    <span className={cn("flex h-8 w-8 items-center justify-center rounded-[10px]", tile)}>
      <Icon aria-hidden className="h-4 w-4" />
    </span>
  );
}

export interface RunRowProps {
  kind: RunKind;
  title: string;
  href: string;
  agentId?: string;
  agent?: AgentEntry;
  view: RunView;
  time: string;
  when: string;
  whenTitle?: string;
  /** Renders a stop button; absent rows show an open chevron. */
  onStop?: () => void;
  stopping?: boolean;
}

export function RunRow({ kind, title, href, agentId, agent, view, time, when, whenTitle, onStop, stopping }: RunRowProps) {
  const name = agentDisplayName(agent, agentId);
  const StatusIcon = STATUS_ICON[view.tone];
  const busy = view.bar.shape === "sweep";
  return (
    <li
      className={cn(
        GRID,
        BAR_TONE[view.tone],
        RUN_TABLE_ROW_HOVER,
        "relative border-t border-border px-4 py-3 transition-colors first:border-t-0",
      )}
    >
      <div className="col-start-1 row-start-1">
        <KindTile kind={kind} agent={agent} agentId={agentId} />
      </div>
      <div className="col-start-2 row-start-1 min-w-0">
        <Link
          to={href}
          className="block truncate text-sm font-semibold text-foreground after:absolute after:inset-0 after:rounded-[inherit] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
        >
          {title}
        </Link>
        <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          {kind !== "agent" ? <span className="shrink-0">{KIND[kind].label}</span> : null}
          {kind !== "agent" && name ? <span aria-hidden className="shrink-0">·</span> : null}
          {name ? (
            <>
              {kind !== "agent" && agentId ? (
                <img
                  src={getAgentAvatarUrl(agent ?? { id: agentId })}
                  onError={handleAvatarError(agent ?? { id: agentId })}
                  alt=""
                  className="h-4 w-4 shrink-0 rounded-full object-cover"
                />
              ) : null}
              <span className="truncate">{name}</span>
              {isRemoteAgent(agent) ? <RemoteAgentBadge /> : null}
            </>
          ) : null}
        </div>
      </div>
      <div className="col-span-4 row-start-2 min-w-0 [@container_run-table_(min-width:44rem)]:col-span-1 [@container_run-table_(min-width:44rem)]:col-start-3 [@container_run-table_(min-width:44rem)]:row-start-1">
        <div className={cn(!busy && "mb-1.5", "flex items-baseline justify-between gap-3 text-xs")}>
          <span className="min-w-0 truncate text-muted-foreground" title={view.detail}>
            {view.detail ?? ""}
          </span>
          <span
            className={cn(
              "inline-flex shrink-0 items-center whitespace-nowrap font-semibold tabular-nums",
              busy ? "gap-1.5" : "gap-1",
              STATUS_TEXT[view.tone],
            )}
          >
            {busy ? <RunBusyDot /> : StatusIcon ? <StatusIcon aria-hidden className="h-3 w-3" /> : null}
            {view.status}
          </span>
        </div>
        {busy ? null : <RunBar bar={view.bar} label={title} valueText={view.status} />}
      </div>
      <div className="col-start-3 row-start-1 whitespace-nowrap text-right text-sm tabular-nums text-foreground [@container_run-table_(min-width:44rem)]:col-start-4">
        {time}
      </div>
      <div className="hidden whitespace-nowrap text-right text-xs text-muted-foreground [@container_run-table_(min-width:44rem)]:col-start-5 [@container_run-table_(min-width:44rem)]:row-start-1 [@container_run-table_(min-width:44rem)]:block" title={whenTitle}>
        {when}
      </div>
      <div className="relative z-10 col-start-4 row-start-1 flex justify-end [@container_run-table_(min-width:44rem)]:col-start-6">
        {onStop ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8 text-muted-foreground hover:text-destructive"
            aria-label={`Stop ${title}`}
            title="Stop"
            disabled={stopping}
            onClick={onStop}
          >
            {stopping ? <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" /> : <Square aria-hidden className="h-3.5 w-3.5 fill-current" />}
          </Button>
        ) : (
          <ChevronRight aria-hidden className="h-4 w-4 text-muted-foreground" />
        )}
      </div>
    </li>
  );
}

export function RunTable({
  columns,
  label,
  children,
  footer,
}: {
  /**
   * Headings for the progress, time and when columns. Leave out for no
   * heading row: the dashboard's list lets its group rows head it instead.
   */
  columns?: { progress: string; time: string; when: string };
  label: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="overflow-hidden rounded-2xl bg-card shadow-surface [container-type:inline-size] [container-name:run-table]">
      {columns ? (
        <div aria-hidden className={cn(GRID, RUN_TABLE_HEADER_FILL, "hidden border-b border-border px-4 py-2 text-xs font-medium text-muted-foreground [@container_run-table_(min-width:44rem)]:grid")}>
          <span />
          <span>Name</span>
          <span>{columns.progress}</span>
          <span className="text-right">{columns.time}</span>
          <span className="text-right">{columns.when}</span>
          <span />
        </div>
      ) : null}
      <ul aria-label={label}>{children}</ul>
      {footer}
    </div>
  );
}

export function RunTableEmpty({ children, compact = false }: { children: ReactNode; compact?: boolean }) {
  return (
    <li className={cn("border-t border-border px-4 text-center text-sm text-muted-foreground first:border-t-0", compact ? "py-3" : "py-7")}>
      {children}
    </li>
  );
}

/** A quiet label row that starts a group inside the one list. */
export function RunTableGroup({ label, meta }: { label: string; meta?: ReactNode }) {
  return (
    <li className={cn(RUN_TABLE_HEADER_FILL, "flex items-baseline gap-2 border-t border-border px-4 py-1.5 text-xs first:border-t-0")}>
      <span className="font-semibold text-foreground">{label}</span>
      {meta ? <span className="tabular-nums text-muted-foreground">{meta}</span> : null}
    </li>
  );
}
