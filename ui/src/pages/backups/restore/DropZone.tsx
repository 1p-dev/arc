import { useCallback, useId, useRef, type DragEvent } from "react";
import { CheckCircle2, FileArchive, Loader2, Pause, Play, Upload, X, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { useIsMobile } from "@/hooks/use-mobile";
import { formatDecimalBytes } from "@/lib/bytes";
import { cn } from "@/lib/utils";
import {
  missingPartNumbers,
  uploadTotals,
  type DroppedPart,
  type RejectReason,
  type RestoreState,
} from "./restore-state";
import { Notice } from "@/components/ui/notice";

const REJECT_WORDS: Record<RejectReason, string> = {
  notBackup: "isn't part of a Player One backup.",
  unreadable: "couldn't be read. Check the file and try again.",
  renamedEncrypted: "is encrypted and was renamed, so Player One can't tell which part it is. Use the name it was downloaded with.",
  zipOfParts: "is a zip of backup parts. Unzip it and drop the parts inside.",
  cutShort: "is missing: the file was cut short, perhaps by a download that stopped. Download the backup again.",
  duplicate: "is already here.",
  otherBackup: "belongs to a different backup.",
};

function partsLabel(numbers: number[]): string {
  if (numbers.length === 1) return `part ${numbers[0]}`;
  return `parts ${numbers.slice(0, -1).join(", ")} and ${numbers[numbers.length - 1]}`;
}

function backupLabel(parts: DroppedPart[]): string {
  const createdAt = parts.find((part) => part.createdAt)?.createdAt;
  const when = createdAt ? new Date(createdAt).toLocaleString() : null;
  const count = `${parts.length} ${parts.length === 1 ? "part" : "parts"}`;
  return when ? `Backup made ${when} (${count})` : `Backup ${parts[0].exportId} (${count})`;
}

/**
 * The drop zone and the files in it. Choose files does everything a drop
 * does, so keyboard, screen reader and phone users lose nothing; errors are
 * tied to the zone's button; progress is a real progressbar per part.
 */
export function DropZone({
  state,
  onFiles,
  onDrag,
  onPause,
  onResume,
  onCancel,
  onKeepBackup,
}: {
  state: RestoreState;
  onFiles: (files: File[]) => void;
  onDrag: (over: boolean) => void;
  onPause: () => void;
  onResume: () => void;
  onCancel: () => void;
  onKeepBackup: (exportId: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const noticeId = useId();
  const hintId = useId();
  const isMobile = useIsMobile();

  const enter = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepth.current += 1;
    if (dragDepth.current === 1) onDrag(true);
  }, [onDrag]);
  const leave = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) onDrag(false);
  }, [onDrag]);
  const over = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }, []);
  const drop = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepth.current = 0;
    onDrag(false);
    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length > 0) onFiles(files);
  }, [onDrag, onFiles]);

  const phase = state.phase;
  const missing = missingPartNumbers(state);
  const hasNotice =
    state.rejected.length > 0 || (missing.length > 0 && phase !== "uploading") || phase === "twoBackups";
  const uploads = Object.entries(state.uploads);
  const totals = uploadTotals(state);
  const overall = totals.total > 0 ? Math.round((totals.done / totals.total) * 100) : 0;
  const failed = uploads.some(([, upload]) => upload.state === "failed");
  const moving = uploads.some(([, upload]) => upload.state === "uploading" || upload.state === "queued");

  // Group the parts of a second backup with the first, for the choice.
  const backups = phase === "twoBackups"
    ? Object.values(
        [...state.parts, ...state.otherParts].reduce<Record<string, DroppedPart[]>>((groups, part) => {
          (groups[part.exportId] ??= []).push(part);
          return groups;
        }, {}),
      )
    : [];

  return (
    <div className="space-y-4" data-assist-surface="Backups › Restore › Drop zone">
      <div
        onDragEnter={enter}
        onDragLeave={leave}
        onDragOver={over}
        onDrop={drop}
        data-testid="restore-drop-zone"
        data-phase={phase}
        className={cn(
          "flex flex-col items-center justify-center gap-3 rounded-lg border-2 border-dashed px-6 py-10 text-center transition-[border-color,box-shadow,background-color] motion-reduce:transition-none",
          state.dragging
            ? "border-primary bg-[color-mix(in_srgb,hsl(var(--primary))_10%,hsl(var(--card)))]"
            : "border-border bg-card",
        )}
      >
        <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-sidebar-accent" aria-hidden="true">
          {phase === "reading" ? (
            <Loader2 className="h-6 w-6 animate-spin text-brand-icon" strokeWidth={1.75} />
          ) : (
            <Upload className="h-6 w-6 text-brand-icon" strokeWidth={1.75} />
          )}
        </div>
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">
            {state.dragging ? "Drop the files to add them" : isMobile ? "Choose the backup files" : "Drop the backup files here"}
          </p>
          <p id={hintId} className="text-xs text-muted-foreground">
            {isMobile
              ? "The single file (Download as one file) on its own, or every part and the manifest if you have it. Backups can be several GB: use Wi-Fi and keep this page open."
              : "The single file (Download as one file) on its own, or every part and the manifest if you have it, all at once or a few at a time, in any order."}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          className="h-11 sm:h-9"
          onClick={() => inputRef.current?.click()}
          disabled={phase === "reading"}
          aria-describedby={hasNotice ? `${noticeId} ${hintId}` : hintId}
          // The zone's one control, so it takes focus first on the tab.
          data-restore-focus
        >
          <FileArchive className="h-4 w-4" aria-hidden="true" />
          Choose files
        </Button>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept=".zip,.age,.json,application/zip,application/json"
          className="hidden"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (files.length > 0) onFiles(files);
          }}
        />
      </div>

      {hasNotice ? (
        <Notice id={noticeId} tone="warning" accent className="space-y-2">
          {state.rejected.map((file, index) => (
            <p key={`${file.name}-${index}`}>
              <span className="font-medium">{file.name}</span> {REJECT_WORDS[file.reason]}
            </p>
          ))}
          {missing.length > 0 && phase !== "twoBackups" ? (
            <p>
              Still needed: <span className="font-medium">{partsLabel(missing)}</span>. Drop {missing.length === 1 ? "it" : "them"} here to carry on.
            </p>
          ) : null}
          {phase === "twoBackups" ? (
            <div className="space-y-2">
              <p>These files come from two different backups. Which one do you want to restore?</p>
              <div className="flex flex-wrap gap-2">
                {backups.map((parts) => (
                  <Button key={parts[0].exportId} type="button" variant="outline" size="sm" onClick={() => onKeepBackup(parts[0].exportId)}>
                    {backupLabel(parts)}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}
        </Notice>
      ) : null}

      {uploads.length > 0 ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-medium">
              {state.paused ? "Paused" : failed ? "Upload stopped" : moving ? "Uploading" : "Uploaded"}
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                {formatDecimalBytes(totals.done)} of {formatDecimalBytes(totals.total)}
              </span>
            </div>
            <div className="flex items-center gap-1">
              {state.paused || failed ? (
                <Button type="button" variant="ghost" size="sm" className="h-8" onClick={onResume}>
                  <Play className="h-4 w-4" aria-hidden="true" />
                  Resume
                </Button>
              ) : moving ? (
                <Button type="button" variant="ghost" size="sm" className="h-8" onClick={onPause}>
                  <Pause className="h-4 w-4" aria-hidden="true" />
                  Pause
                </Button>
              ) : null}
              <Button type="button" variant="ghost" size="sm" className="h-8" onClick={onCancel}>
                <X className="h-4 w-4" aria-hidden="true" />
                Cancel
              </Button>
            </div>
          </div>
          <Progress
            value={overall}
            aria-label="Upload progress"
            aria-valuenow={overall}
            aria-valuetext={`${overall}% uploaded`}
            className="h-2"
          />
          <ul className="space-y-2" aria-label="Files">
            {[...(state.manifest ? [state.manifest] : []), ...state.parts].map((file) => {
              const upload = state.uploads[file.key];
              if (!upload) return null;
              const percent = upload.bytes > 0 ? Math.round((upload.bytesDone / upload.bytes) * 100) : 100;
              const label = "partNumber" in file ? `Part ${file.partNumber}` : "Manifest";
              return (
                <li key={file.key} className="flex items-center gap-3 text-sm">
                  {upload.state === "failed" ? (
                    <XCircle className="h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
                  ) : upload.state === "done" ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-[hsl(var(--status-done))]" aria-hidden="true" />
                  ) : upload.state === "uploading" ? (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" aria-hidden="true" />
                  ) : (
                    <span className="h-4 w-4 shrink-0 rounded-full border border-border" aria-hidden="true" />
                  )}
                  <span className="w-16 shrink-0">{label}</span>
                  <Progress
                    value={percent}
                    aria-label={`${label} upload`}
                    aria-valuenow={percent}
                    aria-valuetext={upload.state === "failed" ? `${label} stopped: ${upload.error ?? "failed"}` : `${percent}%`}
                    className="h-1.5 flex-1"
                  />
                  <span className="w-20 shrink-0 text-right text-xs text-muted-foreground">{formatDecimalBytes(upload.bytes)}</span>
                </li>
              );
            })}
          </ul>
          {uploads.map(([key, upload]) =>
            upload.state === "failed" && upload.error ? (
              <p key={key} role="alert" className="text-xs text-destructive">{upload.error}</p>
            ) : null,
          )}
        </div>
      ) : null}
    </div>
  );
}
