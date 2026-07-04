import { AlertTriangle, Download, FileArchive } from "lucide-react";
import type { WorkspaceDirSummary } from "@/gateway/jobsApi";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { fileKindIcon } from "@/components/workspace/fileTypes";

// Pre-download confirmation for large folder zips: totals + the biggest files
// (a handful, not thousands), so the user knows what they're about to pull.
// Shown only past the size/count thresholds in WorkspaceExplorer.

/** Matches MAX_ZIP_SIZE in plugin/src/zip-builder.ts -- bigger downloads fail server-side. */
const ZIP_LIMIT_BYTES = 500 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

interface DownloadConfirmModalProps {
  open: boolean;
  /** What is being downloaded, e.g. the folder name. */
  label: string;
  summary: WorkspaceDirSummary | null;
  onConfirm: () => void;
  onCancel: () => void;
}

export default function DownloadConfirmModal({
  open,
  label,
  summary,
  onConfirm,
  onCancel,
}: DownloadConfirmModalProps) {
  if (!summary) return null;
  const tooLarge = summary.totalBytes > ZIP_LIMIT_BYTES;
  const shownCount = summary.sample.length;
  const moreCount = summary.fileCount - shownCount;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <div className="flex items-center gap-2 min-w-0">
            <FileArchive className="h-4 w-4 shrink-0 text-muted-foreground" />
            <DialogTitle className="flex-1 truncate">Download “{label}” as zip?</DialogTitle>
          </div>
        </DialogHeader>

        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">
            <span className="font-semibold text-foreground">{summary.fileCount.toLocaleString()}{summary.truncated ? "+" : ""} files</span>
            {summary.dirCount > 0 && <> in {summary.dirCount.toLocaleString()} folders</>}
            {", "}
            <span className="font-semibold text-foreground">{formatBytes(summary.totalBytes)}{summary.truncated ? "+" : ""}</span>
            {" "}before compression.
          </p>

          {summary.sample.length > 0 && (
            <div className="rounded-xl border border-border bg-background overflow-hidden">
              <div className="px-3 py-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground bg-muted/40 border-b border-border">
                Largest files
              </div>
              <div className="max-h-44 overflow-y-auto">
                {summary.sample.map((file) => {
                  const name = file.path.split("/").pop() ?? file.path;
                  const Glyph = fileKindIcon(name);
                  return (
                    <div key={file.path} className="flex items-center gap-2 px-3 py-1.5 text-xs border-b border-border last:border-b-0">
                      <Glyph className="h-3.5 w-3.5 shrink-0 text-brand-icon" />
                      <span className="flex-1 truncate font-mono" title={file.path}>{file.path}</span>
                      <span className="shrink-0 text-muted-foreground tabular-nums">{formatBytes(file.size)}</span>
                    </div>
                  );
                })}
              </div>
              {moreCount > 0 && (
                <div className="px-3 py-1.5 text-[11px] text-muted-foreground border-t border-border">
                  …and {moreCount.toLocaleString()}{summary.truncated ? "+" : ""} more file{moreCount !== 1 ? "s" : ""}
                </div>
              )}
            </div>
          )}

          {tooLarge && (
            <p className="flex items-start gap-2 text-xs text-destructive">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              This exceeds the {formatBytes(ZIP_LIMIT_BYTES)} zip limit and the download would fail.
              Download sub-folders individually instead.
            </p>
          )}

          <div className="flex items-center gap-2 pt-1">
            <Button type="button" size="sm" onClick={onConfirm} disabled={tooLarge}>
              <Download className="h-3.5 w-3.5" />
              Download {formatBytes(summary.totalBytes)}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
