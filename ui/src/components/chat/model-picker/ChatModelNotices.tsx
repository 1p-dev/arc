import { AlertTriangle, Info, X } from "lucide-react";
import { gonePinWords } from "@/lib/chatModelNotices";
import { formatAvailabilityUntil } from "@/lib/modelAvailability";
import type { ModelEffortState } from "@/hooks/useModelEffortState";
import { cn } from "@/lib/utils";
import { WARN_LINE } from "./pickerStyles";

/**
 * Concise, truthful notices for chat model state:
 * - `modelRefusal`: explicit soft refusal returned by `sessions.patch`
 * - `repinNotice`: one-time notice when a disabled/removed pin repinned
 * - `temporaryFallback`: per-turn fallback while keeping the session pin intact
 *
 * Rendered both inside `ModelPickerPanel` and above the chat composer controls
 * so refusals and repins remain visible even after Use closes the modal.
 */
export function ChatModelNotices({
  state,
  compact = false,
  className,
}: {
  state: Pick<
    ModelEffortState,
    "modelRefusal" | "dismissModelRefusal" | "repinNotice" | "dismissRepinNotice" | "temporaryFallback" | "servedBilling"
  >;
  compact?: boolean;
  className?: string;
}) {
  const { modelRefusal, dismissModelRefusal, repinNotice, dismissRepinNotice, temporaryFallback } = state;
  if (!modelRefusal && !repinNotice && !temporaryFallback) return null;

  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {modelRefusal && (
        <div
          data-model-refusal-notice
          role="alert"
          className={cn(
            "flex items-start gap-2 rounded-[9px] border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs leading-[1.45] text-destructive",
            compact && "py-1.5",
          )}
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">{modelRefusal.message}</span>
          {dismissModelRefusal && (
            <button
              type="button"
              onClick={dismissModelRefusal}
              aria-label="Dismiss model refusal notice"
              className="grid h-5 w-5 shrink-0 place-items-center rounded text-destructive/80 transition-colors hover:bg-destructive/15 hover:text-destructive"
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          )}
        </div>
      )}
      {repinNotice && (
        <div
          data-repin-notice
          role="status"
          className={cn(
            "flex items-start gap-2 rounded-[9px] border border-border bg-muted/60 px-2.5 py-2 text-xs leading-[1.45] text-foreground",
            compact && "py-1.5",
          )}
        >
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1">
            {repinNotice.accountOnly ? (
              `${repinNotice.reason}.`
            ) : (
              <>
                Switched from <b className="font-semibold">{repinNotice.oldLabel}</b> ({repinNotice.reason}) to{" "}
                <b className="font-semibold">{repinNotice.newLabel}</b>.
              </>
            )}
          </span>
          {dismissRepinNotice && (
            <button
              type="button"
              onClick={dismissRepinNotice}
              aria-label="Dismiss repin notice"
              className="grid h-5 w-5 shrink-0 place-items-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          )}
        </div>
      )}
      {temporaryFallback && !compact && temporaryFallback.pinGone && (
        <div data-temporary-fallback-banner className={WARN_LINE} role="status">
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
          <span>{gonePinWords({ ...temporaryFallback, billing: state.servedBilling }).banner}</span>
        </div>
      )}
      {temporaryFallback && !compact && !temporaryFallback.pinGone && (
        <div data-temporary-fallback-banner className={WARN_LINE} role="status">
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
          <span>
            Pinned to <b className="font-semibold">{temporaryFallback.pinnedLabel}</b>; this turn is using{" "}
            <b className="font-semibold">{temporaryFallback.fallbackLabel}</b>
            {temporaryFallback.reason ? ` (${temporaryFallback.reason})` : ""}
            {typeof temporaryFallback.retryAt === "number"
              ? ` until ${formatAvailabilityUntil(temporaryFallback.retryAt)}`
              : ""}
            . Your pin stays active.
          </span>
        </div>
      )}
    </div>
  );
}
