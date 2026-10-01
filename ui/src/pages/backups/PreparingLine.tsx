import { Loader2 } from "lucide-react";
import { measuringWords, type ExportEstimateProgress } from "@/gateway/backupApi";

/**
 * "Preparing your backup…": what the Backup tab shows from the moment a backup
 * or a move code is asked for until its parts start to come, with how far the
 * sizing has got when the runtime says. A status line, never a busy button, so
 * it reads the same after the page is left and opened again.
 */
export function PreparingLine({ measuring = null }: { measuring?: ExportEstimateProgress | null }) {
  return (
    <div role="status" className="space-y-1">
      <p className="flex items-center gap-2 text-sm">
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
        Preparing your backup…
      </p>
      {measuring ? <p className="pl-6 text-xs text-muted-foreground">{measuringWords(measuring)}</p> : null}
    </div>
  );
}
