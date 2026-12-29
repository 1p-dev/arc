import { useMemo, useState } from "react";
import { ChevronDown, FileWarning, RefreshCw, Sparkles } from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ExpandingBody } from "@/components/ui/ExpandingBody";
import {
  foldSkipReasonLabel,
  foldUnindexedFileLabel,
  useFoldApi,
  type FoldUnindexedBlock,
  type FoldUnindexedFile,
} from "@/gateway/foldApi";
import { useSiteAssist } from "@/site-assist/SiteAssistContext";
import { cn } from "@/lib/utils";

/** Files shown before the list needs another page. */
const PAGE_SIZE = 10;

function formatBytes(bytes: number | null): string | null {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) return null;
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

const BENIGN = new Set(["tiny_file", "no_chunks", "binary_file", "excluded_by_pattern", "unreadable"]);
function isBenign(reason: string): boolean {
  return BENIGN.has(reason);
}

/**
 * The files this strip names: neither benign nor already in hand.
 *
 * `transient` is Fold saying it retries the file on its own next pass, so it
 * belongs on the retrying line and not in a list headed by a Retry button. The
 * runtime already leaves those out of `actionable`; this keeps the list it
 * renders agreeing with the number above it.
 */
function actionableFoldFiles(block: FoldUnindexedBlock): FoldUnindexedFile[] {
  return block.files.filter((file) => !isBenign(file.reason) && !file.transient);
}

/**
 * The prefilled message. It names the source and the files, because the agent
 * that picks it up needs both and the operator should not have to type either.
 */
export function foldPrepareFilesPrompt(params: {
  projectName: string;
  block: FoldUnindexedBlock;
}): string {
  const { projectName, block } = params;
  const named = actionableFoldFiles(block).slice(0, 20);
  const lines = named.map(
    (file) => `- ${file.path}${formatBytes(file.size) ? ` (${formatBytes(file.size)})` : ""} — ${foldUnindexedFileLabel(file)}`,
  );
  const list =
    lines.length > 0
      ? `\n\n${lines.join("\n")}${named.length < block.actionable ? `\n- ...and ${block.actionable - named.length} more` : ""}`
      : "";
  const listless =
    block.source === "stats_status"
      ? "\n\nThis Fold cannot list the files yet, so start by finding which files under the source are missing from the index."
      : "";
  return (
    `Fold could not index ${block.actionable} file(s) in "${projectName}". ` +
    `Prepare them for indexing: split an oversize export into one file per document, exclude a raw dump, ` +
    `or retry a file that failed. Show me the cost before sending anything large.` +
    list +
    listless
  );
}

/**
 * The warning strip: Fold saw these files and did not index them.
 *
 * Quiet by default. It appears only when something is actionable -- a file over
 * the size limit, a file that failed, or a gap the server cannot explain --
 * because a standing notice about two files too small to chunk is how a warning
 * surface stops being read. Amber rather than red: nobody chose this, it is
 * Fold reporting on itself (ui-design, intent versus automatic).
 *
 * Everything shown is read from the runtime's cached sweep. Rendering this
 * strip makes no Fold request, and neither does expanding it.
 */
export function FoldUnindexedStrip({
  block,
  projectName,
  runtimeId,
  onRetried,
  className,
}: {
  block: FoldUnindexedBlock | null | undefined;
  projectName: string;
  /** Omit to hide Retry: without it there is no index to act on. */
  runtimeId?: string | null;
  onRetried?: () => void;
  className?: string;
}) {
  const api = useFoldApi();
  const { openWithPrompt } = useSiteAssist();
  const [expanded, setExpanded] = useState(false);
  const [shown, setShown] = useState(PAGE_SIZE);
  const [retrying, setRetrying] = useState(false);

  const actionableFiles = useMemo<FoldUnindexedFile[]>(() => (block ? actionableFoldFiles(block) : []), [block]);

  // Quiet when nothing needs a person. Files Fold is retrying by itself do NOT
  // raise the strip: an amber warning that stands while the system is already
  // handling the thing is how a warning surface stops being read. They appear
  // on their own line once the strip is up for a real reason.
  if (!block || block.actionable <= 0) {
    return null;
  }

  const reasons = [...Object.entries(block.byReason)]
    .filter(([reason, count]) => count > 0 && !isBenign(reason))
    .sort((left, right) => right[1] - left[1]);
  const benign = Object.entries(block.byReason).filter(([reason, count]) => count > 0 && isBenign(reason));

  const retry = async () => {
    if (!runtimeId) return;
    setRetrying(true);
    try {
      const result = await api.retryUnindexed({
        runtime_id: runtimeId,
        ...(actionableFiles.length > 0
          ? { paths: actionableFiles.map((file) => file.path) }
          : {}),
      });
      toast.success(
        result.mode === "files"
          ? `Fold is reindexing ${result.paths.length} file(s)`
          : "Fold is reindexing this source",
        { description: "The count updates after the next check." },
      );
      onRetried?.();
    } catch {
      toast.error("Could not ask Fold to retry those files");
    } finally {
      setRetrying(false);
    }
  };

  return (
    <Alert
      tone="warning"
      accent
      className={cn("text-left", className)}
      data-testid="fold-unindexed-strip"
    >
      <FileWarning aria-hidden="true" />
      <AlertDescription className="space-y-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1">
            <p className="font-medium text-foreground">{block.summary}</p>
            {block.source === "stats_status" ? (
              <p className="text-xs text-muted-foreground">
                This search index cannot list the files yet, so these are counts only.
              </p>
            ) : null}
            {block.retryingSummary ? (
              <p className="text-xs text-muted-foreground" data-testid="fold-unindexed-retrying">
                {block.retryingSummary}
              </p>
            ) : null}
            {block.retryQueued ? (
              <p className="text-xs text-muted-foreground">
                A retry is already queued. The count updates after the next check.
              </p>
            ) : null}
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            {runtimeId ? (
              <Button
                size="sm"
                variant="outline"
                className="h-8 text-xs"
                onClick={() => void retry()}
                disabled={retrying}
              >
                <RefreshCw className={cn("mr-1.5 h-3.5 w-3.5", retrying && "animate-spin")} aria-hidden="true" />
                Retry
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              className="h-8 text-xs"
              onClick={() => openWithPrompt(foldPrepareFilesPrompt({ projectName, block }), { mode: "draft" })}
            >
              <Sparkles className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              Ask the agent to prepare them
            </Button>
          </div>
        </div>

        {reasons.length > 0 || benign.length > 0 ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {reasons.map(([reason, count]) => (
              <span key={reason} className="whitespace-nowrap">
                <span className="font-semibold tabular-nums text-foreground">{count.toLocaleString()}</span>{" "}
                {foldSkipReasonLabel(reason)}
              </span>
            ))}
            {benign.map(([reason, count]) => (
              <span key={reason} className="whitespace-nowrap">
                {count.toLocaleString()} {foldSkipReasonLabel(reason)} (fine)
              </span>
            ))}
          </div>
        ) : null}

        {actionableFiles.length > 0 ? (
          <div>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-1 text-xs"
              onClick={() => setExpanded((value) => !value)}
              aria-expanded={expanded}
            >
              <ChevronDown
                className={cn("mr-1 h-3.5 w-3.5 transition-transform", expanded && "rotate-180")}
                aria-hidden="true"
              />
              {expanded ? "Hide the files" : `Show the files (${actionableFiles.length.toLocaleString()})`}
            </Button>
            <ExpandingBody open={expanded} className="pt-2">
              <div className="overflow-x-auto">
                <ul className="min-w-full space-y-1 text-xs">
                  {actionableFiles.slice(0, shown).map((file) => (
                    <li key={file.path} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="break-all font-mono text-foreground">{file.path}</span>
                      {formatBytes(file.size) ? (
                        <span className="tabular-nums text-muted-foreground">{formatBytes(file.size)}</span>
                      ) : null}
                      <span className="text-muted-foreground">{foldUnindexedFileLabel(file)}</span>
                    </li>
                  ))}
                </ul>
                {shown < actionableFiles.length ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="mt-1 h-7 px-1 text-xs"
                    onClick={() => setShown((value) => value + PAGE_SIZE)}
                  >
                    Show {Math.min(PAGE_SIZE, actionableFiles.length - shown)} more
                  </Button>
                ) : null}
                {block.hasMore ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    More files were not listed in this check.
                  </p>
                ) : null}
              </div>
            </ExpandingBody>
          </div>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}
