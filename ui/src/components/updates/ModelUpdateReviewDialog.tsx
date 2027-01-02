import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Loader2, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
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
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useGateway } from "@/gateway/hooks";
import type {
  ApplyModelsResponse,
  ModelsPreviewResult,
  UpdatesCallErrorCode,
  UpdatesCallResult,
  UpdatesStatusSnapshot,
} from "@/gateway/updatesApi";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { recordModelNewsSeen } from "@/lib/modelNews";
import { providerDisplayName } from "@/lib/provider-display";
import { cn } from "@/lib/utils";
import { formatModelDateRange, retiredModelLine } from "./updates-copy";
import {
  UPDATE_PILL_BASE,
  UPDATE_PILL_INFO,
  UPDATE_PILL_NEUTRAL,
  UPDATE_PILL_SUCCESS,
  UPDATE_PILL_WARNING,
} from "./updates-pills";

function byConnectedFirst<T extends { hasAccount: boolean; provider: string; name: string }>(
  items: ReadonlyArray<T>,
): T[] {
  return items.slice().sort((a, b) => {
    if (a.hasAccount !== b.hasAccount) return a.hasAccount ? -1 : 1;
    const providerCmp = providerDisplayName(a.provider).localeCompare(providerDisplayName(b.provider));
    if (providerCmp !== 0) return providerCmp;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Dialog 3: "Review model list updates" (Phase 1).
 *
 * Calls `updates.previewModels` ONLY when opened. Displays real dates (never
 * internal revision numbers), highlights connected accounts, renders retired
 * models accurately for both pay-per-use and subscription accounts, and marks
 * previewed news seen after `updates.applyModels` succeeds so `ModelNewsModal`
 * does not show the exact same news twice.
 */
export function ModelUpdateReviewDialog({
  open,
  onOpenChange,
  status,
  onPreview,
  onApply,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  status: UpdatesStatusSnapshot;
  onPreview: () => Promise<UpdatesCallResult<ModelsPreviewResult>>;
  onApply: () => Promise<UpdatesCallResult<ApplyModelsResponse>>;
}) {
  const gateway = useGateway();
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<ModelsPreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<{ code: UpdatesCallErrorCode; message: string } | null>(null);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const showLoadSpinner = useDelayedTrue(loading, LOADER_DELAY_MS);
  const showApplySpinner = useDelayedTrue(applying, LOADER_DELAY_MS);

  const loadPreview = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setPreview(null);
    setPreviewError(null);
    setApplyError(null);
    const result = await onPreview();
    if (seq !== requestSeqRef.current) return;
    setLoading(false);
    if (!result.ok) {
      setPreview(null);
      setPreviewError({ code: result.code, message: result.message });
      return;
    }
    setPreview(result.data);
  }, [onPreview]);

  useEffect(() => {
    if (!open) {
      requestSeqRef.current += 1;
      setLoading(false);
      setPreview(null);
      setPreviewError(null);
      setApplying(false);
      setApplyError(null);
      return;
    }
    void loadPreview();
  }, [open, loadPreview]);

  const handleApply = async () => {
    if (applying || !preview || preview.upToDate) return;
    setApplying(true);
    setApplyError(null);
    const result = await onApply();
    setApplying(false);
    if (!result.ok) {
      setApplyError(result.message);
      return;
    }
    if (preview.news.length > 0 && gateway) {
      void recordModelNewsSeen(gateway, preview.availableRevision).catch(() => {
        /* non-fatal: ModelNewsModal may still show once if prefs write fails */
      });
    }
    onOpenChange(false);
    toast.success(
      result.data.applied ? "Model list updated." : "Your model list was already up to date.",
    );
  };

  const dateRange = formatModelDateRange(
    preview?.currentModelsDate ?? status.currentModelsDate,
    preview?.availableModelsDate ?? status.pendingModels?.publishedAt ?? null,
  );

  const added = preview ? byConnectedFirst(preview.added) : [];
  const updated = preview ? byConnectedFirst(preview.updated) : [];
  const retired = preview ? byConnectedFirst(preview.retired) : [];
  const hasDiffRows = added.length > 0 || updated.length > 0 || retired.length > 0;
  const canApply = !loading && !applying && !status.applyingModels && preview !== null && !preview.upToDate;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!applying) onOpenChange(next);
      }}
    >
      <DialogContent
        showCloseButton={false}
        data-model-update-review-dialog=""
        className="w-[calc(100vw-2rem)] gap-4 rounded-2xl border-border bg-card p-5 shadow-floating sm:max-w-[560px] sm:p-6"
      >
        <div className="flex items-start justify-between gap-3">
          <DialogHeader className="space-y-1.5 text-left">
            <div className="flex flex-wrap items-center gap-2">
              {dateRange ? <span className={cn(UPDATE_PILL_BASE, UPDATE_PILL_INFO)}>{dateRange}</span> : null}
              <span className={cn(UPDATE_PILL_BASE, UPDATE_PILL_NEUTRAL)}>No restart needed</span>
            </div>
            <DialogTitle className="text-base font-semibold leading-snug tracking-tight text-foreground sm:text-lg">
              Review model list updates
            </DialogTitle>
            <DialogDescription className="text-xs leading-relaxed text-muted-foreground sm:text-sm">
              {preview !== null
                ? "Verified against 1p.dev's signing key. Nothing changes until you apply."
                : "Nothing changes until you apply."}
            </DialogDescription>
          </DialogHeader>
          <DialogClose asChild>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              disabled={applying}
              aria-label="Close"
              title="Close"
              className="relative h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground after:absolute after:-inset-2 after:content-[''] sm:after:hidden [&_svg]:size-4"
            >
              <X aria-hidden="true" />
            </Button>
          </DialogClose>
        </div>

        {loading ? (
          <div className="flex min-h-[120px] items-center justify-center rounded-xl border border-border bg-background px-4 py-6">
            {showLoadSpinner ? (
              <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                <span>Checking model list changes…</span>
              </div>
            ) : null}
          </div>
        ) : previewError ? (
          <Notice tone={previewError.code === "network" ? "warning" : "danger"} accent role="alert">
            <AlertCircle aria-hidden="true" />
            <NoticeText>{previewError.message}</NoticeText>
            <NoticeEnd>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-11 gap-1.5 px-3 text-xs sm:h-8"
                onClick={() => void loadPreview()}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                Try again
              </Button>
            </NoticeEnd>
          </Notice>
        ) : preview ? (
          preview.upToDate ? (
            <div className="rounded-xl border border-border bg-background px-4 py-3 text-sm text-muted-foreground">
              Your model list is already up to date.
            </div>
          ) : (
            <ScrollArea
              fadeScrollbar
              viewportProps={{
                role: "region",
                "aria-label": "Model list changes",
                className: "max-h-[min(52vh,calc(100dvh-20rem))]",
              }}
            >
              <div className="space-y-3 pr-2">
                {hasDiffRows ? (
                  <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-background">
                    {added.map((item) => (
                      <div
                        key={`added:${item.provider}:${item.id}`}
                        data-preview-row="added"
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className={cn(UPDATE_PILL_BASE, UPDATE_PILL_SUCCESS)}>Added</span>
                          <span className="font-semibold text-foreground">{item.name}</span>
                          <span className="text-xs text-muted-foreground">{providerDisplayName(item.provider)}</span>
                        </div>
                        {item.hasAccount ? (
                          <span className={cn(UPDATE_PILL_BASE, UPDATE_PILL_NEUTRAL)}>Connected account</span>
                        ) : null}
                      </div>
                    ))}
                    {updated.map((item) => (
                      <div
                        key={`updated:${item.provider}:${item.id}`}
                        data-preview-row="updated"
                        className="space-y-1 px-3 py-2.5 text-sm"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <span className={cn(UPDATE_PILL_BASE, UPDATE_PILL_INFO)}>Updated</span>
                            <span className="font-semibold text-foreground">{item.name}</span>
                            <span className="text-xs text-muted-foreground">{providerDisplayName(item.provider)}</span>
                          </div>
                          {item.hasAccount ? (
                            <span className={cn(UPDATE_PILL_BASE, UPDATE_PILL_NEUTRAL)}>Connected account</span>
                          ) : null}
                        </div>
                        {item.changes.length > 0 ? (
                          <div className="text-xs text-muted-foreground">{item.changes.join(", ")}</div>
                        ) : null}
                      </div>
                    ))}
                    {retired.map((item) => (
                      <div
                        key={`retired:${item.provider}:${item.id}`}
                        data-preview-row="retired"
                        className="space-y-1 px-3 py-2.5 text-sm"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <span className={cn(UPDATE_PILL_BASE, UPDATE_PILL_WARNING)}>Retired</span>
                            <span className="font-semibold text-foreground">{item.name}</span>
                            <span className="text-xs text-muted-foreground">{providerDisplayName(item.provider)}</span>
                          </div>
                          {item.hasAccount ? (
                            <span className={cn(UPDATE_PILL_BASE, UPDATE_PILL_NEUTRAL)}>Connected account</span>
                          ) : null}
                        </div>
                        <p className="text-xs leading-relaxed text-muted-foreground">{retiredModelLine(item)}</p>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="rounded-xl border border-border bg-background px-3.5 py-3 text-sm text-muted-foreground">
                    {preview.summary ?? "Model list metadata updated."}
                  </div>
                )}

                {preview.news.length > 0 ? (
                  <div
                    data-preview-news=""
                    className="space-y-2 rounded-xl border border-border bg-background px-3.5 py-3"
                  >
                    <div className="text-xs font-semibold text-muted-foreground">Notes</div>
                    <div className="space-y-2 text-xs leading-relaxed text-foreground">
                      {preview.news.map((entry) => (
                        <p key={entry.revision} className="whitespace-pre-line">
                          {entry.text}
                        </p>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            </ScrollArea>
          )
        ) : null}

        {applyError ? (
          <Notice tone="danger" accent role="alert">
            <AlertCircle aria-hidden="true" />
            <NoticeText>{applyError}</NoticeText>
          </Notice>
        ) : null}

        <DialogFooter className="flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center sm:justify-between sm:space-x-0">
          <Button
            type="button"
            variant="outline"
            disabled={applying}
            className="h-11 w-full sm:h-9 sm:w-auto"
            onClick={() => onOpenChange(false)}
          >
            Not now
          </Button>
          <Button
            type="button"
            disabled={!canApply}
            className="h-11 w-full sm:h-9 sm:w-auto"
            onClick={() => void handleApply()}
          >
            {applying && showApplySpinner ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : null}
            {applying || status.applyingModels ? "Updating…" : "Update model list"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
