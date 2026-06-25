import {
  Clock, Play, Pencil, Copy, Trash2, MoreHorizontal,
  CheckCircle2, XCircle, AlertTriangle, Loader2,
} from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { CronJob } from "./cron-utils";
import { formatSchedule, formatSessionTarget, formatRelative, formatAbsolute } from "./cron-utils";
import TimeText from "./TimeText";

type Props = {
  job: CronJob;
  onToggle: (enabled: boolean) => void;
  onRun: () => void;
  onEdit: () => void;
  onClone: () => void;
  onRequestDelete: () => void;
  onShowRuns: () => void;
};

function StatusBadge({ job }: { job: CronJob }) {
  const state = job.state;
  if (state.runningAtMs) {
    return (
      <Badge variant="outline" className="text-blue-600 border-blue-300 bg-blue-50 dark:bg-blue-950 dark:text-blue-400 dark:border-blue-800 gap-1">
        <Loader2 className="w-3 h-3 animate-spin" />
        Running
      </Badge>
    );
  }
  const status = state.lastRunStatus ?? state.lastStatus;
  if (!status) return <Badge variant="outline" className="text-muted-foreground">New</Badge>;
  switch (status) {
    case "ok":
      return (
        <Badge variant="outline" className="text-green-600 border-green-300 bg-green-50 dark:bg-green-950 dark:text-green-400 dark:border-green-800 gap-1">
          <CheckCircle2 className="w-3 h-3" />
          OK
        </Badge>
      );
    case "error":
      return (
        <Badge variant="outline" className="text-destructive border-red-300 bg-red-50 dark:bg-red-950 dark:text-destructive dark:border-red-800 gap-1">
          <XCircle className="w-3 h-3" />
          Error
        </Badge>
      );
    case "skipped":
      return (
        <Badge variant="outline" className="text-yellow-600 border-yellow-300 bg-yellow-50 dark:bg-yellow-950 dark:text-yellow-400 dark:border-yellow-800 gap-1">
          <AlertTriangle className="w-3 h-3" />
          Skipped
        </Badge>
      );
  }
}

export default function CronJobRow({ job, onToggle, onRun, onEdit, onClone, onRequestDelete, onShowRuns }: Props) {
  const isRunning = !!job.state.runningAtMs;

  return (
    <div
      className={`group flex items-center gap-4 px-4 py-3 rounded-lg border transition-colors hover:bg-muted/50 ${
        !job.enabled ? "opacity-60" : ""
      }`}
    >
      {/* Toggle */}
      <Switch
        checked={job.enabled}
        onCheckedChange={onToggle}
        className="shrink-0"
      />

      {/* Main info */}
      <button
        onClick={onShowRuns}
        className="flex-1 min-w-0 text-left"
      >
        <div className="flex items-center gap-2">
          <span className="font-medium text-sm truncate">{job.name}</span>
          {job.agentId && (
            <Badge variant="secondary" className="text-xs shrink-0">
              {job.agentId}
            </Badge>
          )}
        </div>
        {job.description && (
          <p className="text-xs text-muted-foreground mt-0.5 truncate">{job.description}</p>
        )}
        <div className="flex items-center gap-3 mt-1 text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            <Clock className="w-3 h-3" />
            {formatSchedule(job.schedule)}
          </span>
          {job.sessionTarget !== "main" && (
            <Badge variant="outline" className="text-[10px] px-1 py-0">{formatSessionTarget(job.sessionTarget)}</Badge>
          )}
          {job.payload.kind === "agentTurn" && (
            <Badge variant="outline" className="text-[10px] px-1 py-0">agent</Badge>
          )}
          {job.delivery?.mode === "announce" && (
            <Badge variant="outline" className="text-[10px] px-1 py-0">announce</Badge>
          )}
          {job.delivery?.mode === "webhook" && (
            <Badge variant="outline" className="text-[10px] px-1 py-0">webhook</Badge>
          )}
          {job.deleteAfterRun && (
            <Badge variant="outline" className="text-[10px] px-1 py-0">one-shot</Badge>
          )}
        </div>
      </button>

      {/* Status + timing */}
      <div className="flex items-center gap-3 shrink-0">
        <div className="flex flex-col items-end gap-0.5">
          <StatusBadge job={job} />
          {job.state.lastRunAtMs ? (
            <span
              className="text-[10px] text-muted-foreground whitespace-nowrap"
              title={formatAbsolute(job.state.lastRunAtMs)}
            >
              ran {formatRelative(job.state.lastRunAtMs)}
            </span>
          ) : null}
        </div>
        {job.enabled && !isRunning && job.state.nextRunAtMs ? (
          <span className="text-xs text-muted-foreground whitespace-nowrap">
            next <TimeText ms={job.state.nextRunAtMs} />
          </span>
        ) : null}
        {job.state.consecutiveErrors ? (
          <span className="text-xs text-destructive">{job.state.consecutiveErrors} fails</span>
        ) : null}
      </div>

      {/* Actions */}
      <div className="flex items-center gap-1 shrink-0">
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          onClick={onRun}
          disabled={isRunning}
          title="Run now"
        >
          <Play className="w-4 h-4" />
        </Button>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="h-8 w-8">
              <MoreHorizontal className="w-4 h-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={onEdit}>
              <Pencil className="w-4 h-4 mr-2" />
              Edit
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onClone}>
              <Copy className="w-4 h-4 mr-2" />
              Clone
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onShowRuns}>
              <Clock className="w-4 h-4 mr-2" />
              Run history
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="text-destructive"
              onClick={onRequestDelete}
            >
              <Trash2 className="w-4 h-4 mr-2" />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
