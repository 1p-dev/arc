import { useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, Shield, TriangleAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Notice, NoticeText } from "@/components/ui/notice";
import type { PendingArcInfo, UpdatesInstallKind } from "@/gateway/updatesApi";
import { cn } from "@/lib/utils";
import {
  formatModelListDate,
  formatUpgradeCommand,
  formatVersionTag,
  safeReleaseNotesUrl,
  usesComposeUpgradeCommand,
} from "./updates-copy";
import { UPDATE_PILL_BASE, UPDATE_PILL_INFO, UPDATE_PILL_NEUTRAL } from "./updates-pills";

/**
 * Dialog 2: "Update Arc to vX.Y.Z" (Phase 1).
 *
 * Shows the version transition, signing badge, release summary and optional
 * GitHub release-notes link, and manual-upgrade warning when required.
 * - For `installKind === "compose"`, shows the copyable
 *   `cd ~/arc && ./upgrade.sh vX.Y.Z` command with a note for custom install
 *   folders and the upgrade script's backup/disk-space reminder.
 * - For `source`, `package`, or a missing `installKind`, omits the command and
 *   folder line and tells the owner to update the installation the way they
 *   installed it and back up Arc before updating.
 */
export function ArcUpdateDialog({
  open,
  onOpenChange,
  currentVersion,
  installKind,
  pendingArc,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentVersion: string;
  installKind: UpdatesInstallKind | null;
  pendingArc: PendingArcInfo;
}) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const currentTag = formatVersionTag(currentVersion);
  const targetTag = formatVersionTag(pendingArc.version);
  const releasedDate = formatModelListDate(pendingArc.releasedAt);
  const notesUrl = safeReleaseNotesUrl(pendingArc.releaseNotesUrl);
  const command = formatUpgradeCommand(pendingArc.version);
  const showComposeCommand = usesComposeUpgradeCommand({ installKind }) && command !== null;
  const summary =
    pendingArc.summary.trim() ||
    `A newer signed release of Arc is available. See the release notes for what changed in ${targetTag}.`;

  const handleCopy = async () => {
    if (!command) return;
    setCopyFailed(false);
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard unavailable");
      }
      await navigator.clipboard.writeText(command);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyFailed(true);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        scrolls
        showCloseButton={false}
        data-arc-update-dialog=""
        className="max-h-[min(92vh,calc(100dvh-2rem))] w-[calc(100vw-2rem)] rounded-2xl border-border bg-card shadow-floating [--window-ground:var(--card)] sm:max-w-[540px]"
        bodyClassName="gap-4 p-5 sm:p-6"
      >
        <div className="flex items-start justify-between gap-3">
          <DialogHeader className="space-y-1.5 text-left">
            <div className="flex flex-wrap items-center gap-2">
              <span className={cn(UPDATE_PILL_BASE, UPDATE_PILL_INFO)}>
                {currentTag} → {targetTag}
              </span>
              <span className={cn(UPDATE_PILL_BASE, UPDATE_PILL_NEUTRAL)}>Signed by 1p.dev</span>
              {releasedDate ? (
                <span className={cn(UPDATE_PILL_BASE, UPDATE_PILL_NEUTRAL)}>{releasedDate}</span>
              ) : null}
            </div>
            <DialogTitle className="text-base font-semibold leading-snug tracking-tight text-foreground sm:text-lg">
              Update Arc to {targetTag}
            </DialogTitle>
            <DialogDescription className="sr-only">
              How to update this self-hosted Arc installation from {currentTag} to {targetTag}.
            </DialogDescription>
          </DialogHeader>
          <DialogClose asChild>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="Close"
              title="Close"
              className="relative h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground after:absolute after:-inset-2 after:content-[''] sm:after:hidden [&_svg]:size-4"
            >
              <X aria-hidden="true" />
            </Button>
          </DialogClose>
        </div>

        <p className="text-sm leading-relaxed text-foreground">
          {summary}
          {notesUrl ? (
            <a
              href={notesUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="ml-1.5 inline-flex items-center gap-0.5 font-medium text-[hsl(var(--tone-info-fg))] underline underline-offset-2 hover:opacity-80"
            >
              Release notes
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            </a>
          ) : null}
        </p>

        {pendingArc.requiresManualUpgrade && pendingArc.manualReason ? (
          <Notice tone="warning" accent>
            <TriangleAlert aria-hidden="true" />
            <NoticeText>{pendingArc.manualReason}</NoticeText>
          </Notice>
        ) : null}

        {showComposeCommand ? (
          <div className="space-y-1.5">
            <div className="text-xs font-semibold text-muted-foreground">Run on the machine hosting Arc</div>
            <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-muted/60 px-3 py-2.5">
              <code className="min-w-0 break-words font-mono text-xs text-foreground">{command}</code>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-11 shrink-0 gap-1.5 px-3 text-xs sm:h-8"
                onClick={() => void handleCopy()}
              >
                {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              If Arc is installed in another folder, use that folder instead of{" "}
              <code className="font-mono text-foreground">~/arc</code>.
            </p>
            {copyFailed ? (
              <p role="status" className="text-xs text-muted-foreground">
                Could not copy automatically. Select and copy the command above.
              </p>
            ) : null}
          </div>
        ) : (
          <div className="rounded-xl border border-border bg-muted/60 px-3.5 py-2.5 text-sm leading-relaxed text-foreground">
            Update this installation the way you installed it.
          </div>
        )}

        <div className="flex items-start gap-2.5 rounded-xl bg-muted/70 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
          <Shield className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span>
            {showComposeCommand
              ? "The upgrade script checks free disk space and offers a full backup of your Arc and Fold data before changing anything."
              : "Back up your Arc before you update."}
          </span>
        </div>

        <DialogFooter className="flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center sm:justify-between sm:space-x-0">
          <span className="text-xs text-muted-foreground">Verified by 1p.dev signature</span>
          <Button
            type="button"
            className="h-11 w-full sm:h-9 sm:w-auto"
            onClick={() => onOpenChange(false)}
          >
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
