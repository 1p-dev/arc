/* eslint-disable react-refresh/only-export-components */
import { useId, useState } from "react";
import { AlertTriangle, Clock3, Pause, Play, RefreshCw } from "lucide-react";

import type {
  FoldRuntimeHealth,
  FoldRuntimeItem,
  FoldRuntimeTokenTotals,
  FoldStatus,
  MemorySystemFoldStatus,
} from "@/gateway/foldApi";
import { cn } from "@/lib/utils";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";

export type FoldStatusTone = "ready" | "active" | "waiting" | "paused" | "error" | "unknown";

export type FoldStatusPresentation = {
  label: string;
  description: string;
  tone: FoldStatusTone;
};

const FOLD_STATUS_PRESENTATIONS: Record<string, FoldStatusPresentation> = {
  ready: {
    label: "Ready",
    description: "The index is up to date.",
    tone: "ready",
  },
  indexing: {
    label: "Updating",
    description: "New or changed material is being indexed.",
    tone: "active",
  },
  waiting: {
    label: "Waiting",
    description: "Indexing work is waiting to continue.",
    tone: "waiting",
  },
  indexing_pausing: {
    label: "Pausing",
    description: "Fold is finishing the current item before it pauses.",
    tone: "waiting",
  },
  indexing_paused: {
    label: "Paused",
    description: "Background indexing is paused.",
    tone: "paused",
  },
  llm_not_available: {
    label: "Language service unavailable",
    description: "Indexing will continue when language work is available.",
    tone: "error",
  },
  semantic_not_available: {
    label: "Search indexing unavailable",
    description: "Indexing will continue when the search service is available.",
    tone: "error",
  },
  indexing_error: {
    label: "Needs attention",
    description: "Recent indexing work did not finish.",
    tone: "error",
  },
};

// Opaque tints of the status tones with their readable text shade (ui-tokens:
// text sits on opaque paint, never on a translucent fill). Updating is the
// running tone, as on Activity. Paused is a neutral tint of the muted text, not
// --muted, which is one step from the dark card and vanished there.
const STATUS_CLASSES: Record<FoldStatusTone, string> = {
  ready: "border-transparent bg-[color-mix(in_srgb,hsl(var(--tone-success))_14%,hsl(var(--card)))] text-[hsl(var(--tone-success-fg))]",
  active: "border-transparent bg-[color-mix(in_srgb,hsl(var(--tone-info))_14%,hsl(var(--card)))] text-[hsl(var(--tone-info-fg))]",
  waiting: "border-transparent bg-[color-mix(in_srgb,hsl(var(--tone-warning))_16%,hsl(var(--card)))] text-[hsl(var(--tone-warning-fg))]",
  paused: "border-transparent bg-[color-mix(in_srgb,hsl(var(--muted-foreground))_14%,hsl(var(--card)))] text-muted-foreground",
  error: "border-transparent bg-[color-mix(in_srgb,hsl(var(--tone-danger))_14%,hsl(var(--card)))] text-[hsl(var(--tone-danger-fg))]",
  unknown: "border-transparent bg-[color-mix(in_srgb,hsl(var(--muted-foreground))_14%,hsl(var(--card)))] text-muted-foreground",
};

export function foldStatusPresentation(status: string | null | undefined): FoldStatusPresentation {
  if (!status) {
    return {
      label: "Unknown",
      description: "The current index state is unavailable.",
      tone: "unknown",
    };
  }
  return FOLD_STATUS_PRESENTATIONS[status] ?? {
    label: "Unknown",
    description: "Player One does not yet recognise this index state.",
    tone: "unknown",
  };
}

export function foldBindingPresentation(
  status: MemorySystemFoldStatus | null | undefined,
  server?: FoldStatus | null,
): FoldStatusPresentation {
  if (!status) {
    return {
      label: "Unknown",
      description: "The search connection could not be checked.",
      tone: "unknown",
    };
  }
  if (!status.configured || status.health === "unbound") {
    return {
      label: "Not connected",
      description: "Connect search to make this Memory Space available to recall.",
      tone: "unknown",
    };
  }
  if (foldTabServerNotAnswering(status, server)) {
    return {
      label: "Not answering",
      description: "",
      tone: "error",
    };
  }
  if (
    status.health === "half_binding" ||
    status.health === "stale_root" ||
    status.health === "dead_binding" ||
    status.health === "endpoint_mismatch"
  ) {
    return {
      label: "Needs repair",
      description: "Repair the search connection before checking its index.",
      tone: "error",
    };
  }
  if (foldTabWaitingForAiAccount(status)) {
    return {
      label: "Waiting for an AI account",
      description: "Indexing starts by itself within a minute of connecting one.",
      tone: "waiting",
    };
  }
  return foldStatusPresentation(memoryRuntimeHealth(status)?.status ?? "ready");
}

/** Shared reason shown on disabled Fold tab controls while indexing waits for an AI account. */
export const FOLD_WAITING_FOR_AI_ACCOUNT_REASON =
  "Waiting for an AI account. Indexing starts by itself within a minute of connecting one.";

/**
 * Whether this Memory Space's Fold index is waiting for an AI account: Fold
 * paused the indexing job with `provider_unavailable` and the runtime confirmed
 * no chat model is connected yet, while the operator has not manually paused
 * indexing.
 */
export function foldTabWaitingForAiAccount(
  status: MemorySystemFoldStatus | null | undefined,
): boolean {
  if (!status || !status.configured || status.health !== "live") {
    return false;
  }
  if (status.waiting_for_ai_account !== true) {
    return false;
  }
  return !foldHealthIsPaused(memoryRuntimeHealth(status));
}

/**
 * Whether Fold itself is configured and its health check failed. Applies on
 * both self-hosted and hosted installs; shell-level hints additionally require
 * `selfHosted: true` (`foldNotAnsweringHintShows`).
 */
export function foldServerNotAnswering(server: FoldStatus | null | undefined): boolean {
  return server?.configured === true && server.healthy === false;
}

/**
 * Whether a Memory Space's `dead_binding` reading is caused by Fold not
 * answering rather than a missing project, so repair actions would only fail.
 */
export function foldTabServerNotAnswering(
  binding: MemorySystemFoldStatus | null | undefined,
  server: FoldStatus | null | undefined,
): boolean {
  return binding?.health === "dead_binding" && foldServerNotAnswering(server);
}

/**
 * Whether to tell the operator how to find out why Fold is down: Fold is
 * configured, its health check failed, and the runtime says this is a
 * self-hosted Compose install. A hosted install never sends `selfHosted`, so
 * it never sees a hint it has no shell to follow; no reading means no hint.
 */
export function foldNotAnsweringHintShows(server: FoldStatus | null | undefined): boolean {
  return foldServerNotAnswering(server) && server?.selfHosted === true;
}

/**
 * The same, for a Memory Space's Fold tab. A Fold that doesn't answer is filed
 * as `dead_binding` there, the same as a project Fold no longer has, so the
 * server reading tells the two apart: only a down Fold gets the hint.
 */
export function foldTabNotAnsweringHintShows(
  binding: MemorySystemFoldStatus | null | undefined,
  server: FoldStatus | null | undefined,
): boolean {
  return foldTabServerNotAnswering(binding, server) && server?.selfHosted === true;
}

/** One line saying why memory search is off and where to look, for a self-hosted install whose Fold is down. */
export function FoldNotAnsweringHint({ className }: { className?: string }) {
  return (
    <p data-fold-not-answering-hint className={cn("text-sm text-muted-foreground", className)}>
      Memory search is off because Fold isn&apos;t answering. Run{" "}
      <code className="font-mono text-[0.95em]">./smoke-check.sh</code> in your Arc install folder to see why.
    </p>
  );
}

export function memoryRuntimeHealth(
  status: MemorySystemFoldStatus | null | undefined,
): FoldRuntimeHealth | null {
  return status?.runtime ?? status?.runtime_health ?? null;
}

export function foldHealthIsBusy(health: FoldRuntimeHealth | null | undefined): boolean {
  return health?.status === "indexing" || health?.status === "indexing_pausing";
}

export function foldHealthIsPaused(health: FoldRuntimeHealth | null | undefined): boolean {
  return health?.status === "indexing_paused" || health?.pause?.phase === "paused";
}

export function foldItemCanWrite(item: FoldRuntimeItem): boolean {
  return (
    item.available !== false &&
    item.mutation_allowed !== false &&
    item.writable !== false &&
    item.can_write !== false
  );
}

export function formatFoldTokens(tokens: number | null | undefined): string {
  const value = typeof tokens === "number" && Number.isFinite(tokens) ? tokens : 0;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return value.toLocaleString();
}

export function formatFoldDate(value: string | null | undefined): string {
  if (!value) return "Not yet";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown";
  return date.toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function foldProgressPercent(health: FoldRuntimeHealth | null | undefined): number | null {
  const progress = health?.indexing?.progress ?? health?.progress;
  if (!progress) return null;
  if (typeof progress.percent === "number" && Number.isFinite(progress.percent)) {
    return Math.max(0, Math.min(100, progress.percent));
  }
  if (
    typeof progress.completed === "number" &&
    typeof progress.total === "number" &&
    progress.total > 0
  ) {
    return Math.max(0, Math.min(100, (progress.completed / progress.total) * 100));
  }
  return null;
}

export function FoldStatusBadge({
  status,
  presentation: explicitPresentation,
  className,
}: {
  status?: string | null;
  presentation?: FoldStatusPresentation;
  className?: string;
}) {
  const presentation = explicitPresentation ?? foldStatusPresentation(status);
  return (
    <Badge
      variant="outline"
      className={cn("gap-1.5 whitespace-nowrap", STATUS_CLASSES[presentation.tone], className)}
      title={presentation.description || undefined}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-current [corner-shape:round]" aria-hidden="true" />
      {presentation.label}
    </Badge>
  );
}

export function FoldIndexProgress({ health }: { health: FoldRuntimeHealth }) {
  const progress = health.indexing?.progress ?? health.progress;
  const percent = foldProgressPercent(health);
  const completed = progress?.completed;
  const total = progress?.total;
  if (percent === null && completed == null && total == null) return null;

  return (
    <div className="space-y-1.5" aria-label="Indexing progress">
      <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
        <span>Indexing progress</span>
        <span className="tabular-nums">
          {completed != null && total != null
            ? `${completed.toLocaleString()} of ${total.toLocaleString()}`
            : percent != null
              ? `${Math.round(percent)}%`
              : "In progress"}
        </span>
      </div>
      <Progress value={percent ?? 0} className="h-1.5" />
    </div>
  );
}

function usageMetric(label: string, value: number) {
  return { label, value };
}

export function FoldUsageSummary({
  usage,
  compact = false,
}: {
  usage: FoldRuntimeTokenTotals | null | undefined;
  compact?: boolean;
}) {
  if (!usage) {
    return <p className="text-xs text-muted-foreground">Usage is not available yet.</p>;
  }

  const metrics = [
    usageMetric("Total", usage.total_tokens),
    usageMetric("Indexing", usage.indexing_tokens),
    usageMetric("Searches", usage.search_tokens),
    ...(usage.other_tokens > 0 ? [usageMetric("Other Fold work", usage.other_tokens)] : []),
  ];

  if (compact) {
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        {metrics.map((metric) => (
          <span key={metric.label} className="whitespace-nowrap text-muted-foreground">
            {metric.label}{" "}
            <span className="font-semibold tabular-nums text-foreground">
              {formatFoldTokens(metric.value)}
            </span>
          </span>
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {metrics.map((metric) => (
          <div key={metric.label} className="rounded-lg border border-border bg-card px-3 py-2.5">
            <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
              {metric.label}
            </div>
            <div className="mt-0.5 text-base font-semibold tabular-nums">
              {formatFoldTokens(metric.value)}
            </div>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>
          {usage.requests.toLocaleString()} request{usage.requests === 1 ? "" : "s"}
        </span>
        {usage.estimated_requests > 0 ? <span>Some usage is estimated.</span> : null}
      </div>
    </div>
  );
}

type PauseChoice = "1h" | "24h" | "custom" | "manual";

export function PauseIndexingDialog({
  open,
  onOpenChange,
  title = "Pause indexing",
  count = 1,
  busy = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  count?: number;
  busy?: boolean;
  onConfirm: (until: string | null) => void | Promise<void>;
}) {
  const [choice, setChoice] = useState<PauseChoice>("1h");
  const [customValue, setCustomValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const customId = useId();

  const submit = async () => {
    let until: string | null = null;
    if (choice === "1h" || choice === "24h") {
      const hours = choice === "1h" ? 1 : 24;
      until = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
    } else if (choice === "custom") {
      const date = new Date(customValue);
      if (!customValue || Number.isNaN(date.getTime()) || date.getTime() <= Date.now()) {
        setError("Choose a future date and time.");
        return;
      }
      until = date.toISOString();
    }
    setError(null);
    await onConfirm(until);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (busy) return;
        setError(null);
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent data-assist-surface="Pause Fold indexing">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {`Pause ${count} search ${count === 1 ? "index" : "indexes"}.`}{" "}
            Search and recall will still work. New changes will wait and keep their place.
            Searches and other on-demand Fold work can still use tokens.
          </DialogDescription>
        </DialogHeader>
        <RadioGroup
          value={choice}
          onValueChange={(value) => setChoice(value as PauseChoice)}
          className="gap-1"
          aria-label="Pause duration"
        >
          {[
            { value: "1h", label: "One hour" },
            { value: "24h", label: "24 hours" },
            { value: "custom", label: "Choose a date and time" },
            { value: "manual", label: "Until I resume it" },
          ].map((option) => (
            <Label
              key={option.value}
              className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-2 text-sm hover:bg-muted"
            >
              <RadioGroupItem value={option.value} />
              {option.label}
            </Label>
          ))}
        </RadioGroup>
        {choice === "custom" ? (
          <div className="space-y-1.5">
            <Label htmlFor={customId}>Resume at</Label>
            <Input
              id={customId}
              type="datetime-local"
              value={customValue}
              onChange={(event) => setCustomValue(event.target.value)}
              className="min-h-11"
            />
          </div>
        ) : null}
        {error ? (
          <Alert variant="destructive">
            <AlertTriangle aria-hidden="true" />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button type="button" onClick={() => void submit()} disabled={busy}>
            {busy ? <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Pause className="h-4 w-4" aria-hidden="true" />}
            Pause indexing
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function FullReindexDialog({
  open,
  onOpenChange,
  memoryCount,
  fileCount,
  busy = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  memoryCount?: number | null;
  fileCount?: number | null;
  busy?: boolean;
  onConfirm: () => void | Promise<void>;
}) {
  const scale = [
    memoryCount != null
      ? `${memoryCount.toLocaleString()} memor${memoryCount === 1 ? "y" : "ies"}`
      : null,
    fileCount != null ? `${fileCount.toLocaleString()} file${fileCount === 1 ? "" : "s"}` : null,
  ].filter(Boolean);

  return (
    <AlertDialog open={open} onOpenChange={(nextOpen) => !busy && onOpenChange(nextOpen)}>
      <AlertDialogContent data-assist-surface="Full Fold re-index">
        <AlertDialogHeader>
          <AlertDialogTitle>Full re-index?</AlertDialogTitle>
          <AlertDialogDescription className="space-y-2">
            <span className="block">
              {scale.length > 0
                ? `${scale.join(" across ")} will be processed again.`
                : "Every item in this search index will be processed again."}
            </span>
            <span className="block">
              Every item will be analysed again, which uses tokens. Recent changes normally index
              automatically, so use this only when the index looks incomplete or out of date.
            </span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => void onConfirm()} disabled={busy}>
            {busy ? <RefreshCw className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> : null}
            Start full re-index
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function FoldPausedNote({
  until,
  fullReindexWaiting = false,
}: {
  until?: string | null;
  fullReindexWaiting?: boolean;
}) {
  return (
    <Alert tone="info" accent>
      <Clock3 aria-hidden="true" />
      <AlertDescription className="space-y-1">
        <p>
          Search and recall still work. New changes will wait here and keep their place until
          indexing resumes.
        </p>
        {until ? <p>Indexing will resume automatically on {formatFoldDate(until)}.</p> : null}
        {fullReindexWaiting ? <p>Full re-index waiting.</p> : null}
      </AlertDescription>
    </Alert>
  );
}

export function FoldResumeButton({
  busy,
  onClick,
  className,
}: {
  busy?: boolean;
  onClick: () => void;
  className?: string;
}) {
  return (
    <Button
      type="button"
      size="sm"
      className={cn("min-h-11 sm:min-h-8", className)}
      disabled={busy}
      onClick={onClick}
    >
      {busy ? <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Play className="h-4 w-4" aria-hidden="true" />}
      Resume indexing
    </Button>
  );
}
