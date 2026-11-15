import { FileText, FolderOpen, MemoryStick, Pause, RefreshCw } from "lucide-react";
import { Link } from "react-router-dom";

import {
  FoldIndexProgress,
  FoldPausedNote,
  FoldResumeButton,
  FoldStatusBadge,
  FoldUsageSummary,
  foldHealthIsPaused,
  foldItemCanWrite,
  formatFoldDate,
  formatFoldTokens,
} from "@/components/fold/FoldRuntimeUi";
import { Button } from "@/components/ui/button";
import {
  describeFoldSkipReasons,
  type FoldRuntimeHealth,
  type FoldRuntimeItem,
  type FoldRuntimeUsage,
} from "@/gateway/foldApi";
import { cn } from "@/lib/utils";
import { FOLD_ACTION_BUTTON_CLASS } from "./fold-page-classes";

const LINK_CLASS =
  "inline-flex min-w-0 items-center gap-1 rounded-sm hover:text-foreground hover:underline focus-visible:text-foreground [@media(pointer:coarse)]:min-h-6";

/** What in Player One the index serves: its Memory Spaces and workspaces as links, its sources as names. */
function IndexLinks({ item }: { item: FoldRuntimeItem }) {
  const { memory_spaces, workspaces, sources } = item.associations;
  if (memory_spaces.length + workspaces.length + sources.length === 0) {
    return <p className="text-xs text-muted-foreground">Nothing in Player One links to this index.</p>;
  }
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {memory_spaces.map((memory) => (
        <Link
          key={`memory:${memory.slug}`}
          to={`/manage/memories/${encodeURIComponent(memory.slug)}/fold`}
          className={LINK_CLASS}
        >
          <MemoryStick className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{memory.title ?? "Memory Space"}</span>
        </Link>
      ))}
      {workspaces.map((workspace) => (
        <Link
          key={`workspace:${workspace.id}`}
          to={`/workspaces/${encodeURIComponent(workspace.id)}?tab=knowledge`}
          className={LINK_CLASS}
        >
          <FolderOpen className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{workspace.name}</span>
        </Link>
      ))}
      {sources.map((source) => (
        <span key={`source:${source.id}`} className="inline-flex min-w-0 items-center gap-1">
          <FileText className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{source.name}</span>
        </span>
      ))}
    </div>
  );
}

function Figure({ value, label, title }: { value: number; label: string; title?: string }) {
  return (
    <span title={title}>
      <span className="font-medium tabular-nums text-foreground">{value.toLocaleString()}</span> {label}
    </span>
  );
}

/**
 * One index: its name and state, what it serves, its counts and tokens on the
 * left; its one action on the right (under it on a phone). The row the page
 * was opened on (`?project=`) is marked with the selection ring.
 */
export function FoldIndexRow({
  item,
  health,
  usage,
  rangeLabel,
  highlighted,
  busy,
  onPause,
  onResume,
}: {
  item: FoldRuntimeItem;
  health?: FoldRuntimeHealth;
  usage?: FoldRuntimeUsage;
  rangeLabel: string;
  highlighted: boolean;
  busy: boolean;
  onPause: () => void;
  onResume: () => void;
}) {
  const writable = foldItemCanWrite(item);
  const paused = foldHealthIsPaused(health);
  const pausing = health?.status === "indexing_pausing" || health?.pause?.phase === "pausing";
  const memoryCount = health?.memory_count ?? item.memory_count;
  const sourceFiles = health?.source_files ?? item.source_files;
  const filesSkipped = health?.files_skipped ?? null;
  const lastIndexed = health?.last_indexed ?? item.last_indexed;
  const runUsage = health?.indexing?.token_usage;

  return (
    <article
      id={`fold-runtime-${item.runtime_id}`}
      tabIndex={highlighted ? -1 : undefined}
      data-runtime-id={item.runtime_id}
      aria-labelledby={`fold-runtime-name-${item.runtime_id}`}
      className={cn(
        "grid scroll-mt-24 gap-3 px-4 py-4 transition-[background-color,box-shadow] first:rounded-t-xl last:rounded-b-xl sm:px-5 lg:grid-cols-[minmax(0,1fr)_auto] lg:gap-6",
        highlighted &&
          "bg-[color-mix(in_srgb,hsl(var(--brand-icon))_4%,hsl(var(--card)))] shadow-[inset_0_0_0_1.5px_hsl(var(--ring)/0.35)]",
      )}
    >
      <div className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h4 id={`fold-runtime-name-${item.runtime_id}`} className="min-w-0 break-words text-sm font-semibold text-foreground">
            {item.name}
          </h4>
          <FoldStatusBadge status={health?.status} />
        </div>
        <IndexLinks item={item} />
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {memoryCount != null ? <Figure value={memoryCount} label={memoryCount === 1 ? "memory" : "memories"} /> : null}
          {sourceFiles != null ? <Figure value={sourceFiles} label={sourceFiles === 1 ? "file" : "files"} /> : null}
          {filesSkipped ? (
            <Figure
              value={filesSkipped}
              label="skipped"
              title={describeFoldSkipReasons(health?.skipped_by_reason)}
            />
          ) : null}
          <span>{lastIndexed ? `Last indexed ${formatFoldDate(lastIndexed)}` : "Not indexed yet"}</span>
        </p>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
          <span className="text-muted-foreground">Tokens, {rangeLabel}:</span>
          <FoldUsageSummary usage={usage} compact />
        </div>
        {health ? <FoldIndexProgress health={health} /> : null}
        {runUsage ? (
          <p className="text-xs text-muted-foreground">
            This indexing run:{" "}
            <span className="font-medium tabular-nums text-foreground">
              {formatFoldTokens(runUsage.total_tokens)} tokens
            </span>
          </p>
        ) : null}
        {paused ? (
          <FoldPausedNote
            until={health?.pause?.until}
            fullReindexWaiting={health?.pause?.deferred_work?.full_reindex}
          />
        ) : null}
      </div>
      <div className="flex lg:justify-end">
        {paused && writable ? (
          <FoldResumeButton busy={busy} onClick={onResume} className={cn(FOLD_ACTION_BUTTON_CLASS, "w-full sm:w-auto")} />
        ) : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={cn(FOLD_ACTION_BUTTON_CLASS, "w-full sm:w-auto")}
            disabled={busy || !writable || pausing || paused}
            onClick={onPause}
          >
            {busy ? (
              <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Pause className="h-4 w-4" aria-hidden="true" />
            )}
            {!writable ? "Read-only access" : pausing ? "Pausing…" : "Pause indexing"}
          </Button>
        )}
      </div>
    </article>
  );
}
