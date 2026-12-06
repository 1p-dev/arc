/**
 * Section 1 of the Account Detail modal: the "Use in Arc" master switch,
 * its vendor-warning confirm dialog, machine-account overlap note, machine
 * sign-in read-only line, and router-copy controls ("Pause in the router too").
 *
 * Provider-free: every warning, link, default, and computer name arrives via props.
 */

import { useId, useState } from "react";
import { ExternalLink, PauseCircle, PlayCircle } from "lucide-react";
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
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import {
  displayLinkHost,
  formatCheckedAt,
  shortWarningText,
  type AccountUseState,
} from "@/lib/accountUse";
import { cn } from "@/lib/utils";
import { DETAIL_CARD, DetailSection } from "./DetailSection";

export interface RouterCopyControlsProps {
  routerLabel: string;
  managementHref?: string;
  routerPaused: boolean;
  pausing?: boolean;
  onSetRouterPaused?: (paused: boolean) => void;
}

export interface UseInArcSectionProps {
  profileId: string;
  accountName: string;
  /** Present for non-machine accounts that carry a Use in Arc switch. */
  arcUse?: AccountUseState;
  /** Machine sign-ins have no Use in Arc switch; show this read-only line instead. */
  machineOnlyLine?: string;
  /** Router connections have no Use in Arc switch of their own; show this read-only line instead. */
  routerConnectionLine?: string;
  /** Extra risk sentence when the same email is also signed in on a paired computer. */
  overlapLine?: string;
  busy?: boolean;
  disabled?: boolean;
  onChange?: (allowed: boolean) => void;
  /** Extra router-copy note and "Pause in the router too" controls. */
  routerCopy?: RouterCopyControlsProps;
}

export function UseInArcSection({
  profileId,
  accountName,
  arcUse,
  machineOnlyLine,
  routerConnectionLine,
  overlapLine,
  busy = false,
  disabled = false,
  onChange,
  routerCopy,
}: UseInArcSectionProps) {
  const lineId = useId();
  const [confirmOnOpen, setConfirmOnOpen] = useState(false);
  const [whyOpen, setWhyOpen] = useState(false);
  const [routerConfirmAction, setRouterConfirmAction] = useState<"pause" | "resume" | null>(null);

  if (machineOnlyLine) {
    return (
      <DetailSection title="Use in Arc" description={null}>
        <div className={cn(DETAIL_CARD, "px-4 py-3")} data-use-in-arc-machine={profileId}>
          <p className="text-sm text-foreground">{machineOnlyLine}</p>
        </div>
      </DetailSection>
    );
  }

  if (!arcUse && routerConnectionLine) {
    return (
      <DetailSection title="Use in Arc" description={null}>
        <div className={cn(DETAIL_CARD, "px-4 py-3")} data-use-in-arc-router-connection={profileId}>
          <p className="text-sm text-foreground">{routerConnectionLine}</p>
        </div>
      </DetailSection>
    );
  }

  if (!arcUse) return null;

  const isOn = arcUse.allowed;
  const offByVendorDefault = !isOn && !arcUse.setting && arcUse.default === "off" && Boolean(arcUse.warning);
  const inlineWarning = arcUse.default === "on" && Boolean(arcUse.warning);
  const shortWarn = shortWarningText(arcUse.warning);
  const checkedLabel = formatCheckedAt(arcUse.checkedAt);

  const handleToggle = (next: boolean) => {
    if (!onChange) return;
    // Confirm stays only for turning on a switch whose default is off.
    if (next && arcUse.default === "off" && (arcUse.warning || overlapLine)) {
      setConfirmOnOpen(true);
      return;
    }
    onChange(next);
  };

  return (
    <>
      <DetailSection title="Use in Arc" description={null}>
        <div className={cn(DETAIL_CARD, "space-y-3 px-4 py-3")} data-use-in-arc={profileId}>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-medium text-foreground" aria-hidden="true">
                Use in Arc
              </span>
              <Switch
                checked={isOn}
                disabled={busy || disabled || !onChange}
                onCheckedChange={handleToggle}
                aria-describedby={lineId}
                aria-label={`Use ${accountName} in Arc`}
                data-use-in-arc-switch
              />
            </div>

            <p id={lineId} className="text-xs leading-relaxed text-muted-foreground" data-use-in-arc-status>
              {isOn ? (
                "Arc may use this account."
              ) : offByVendorDefault && shortWarn ? (
                <>
                  Off by default: {shortWarn}{" "}
                  <button
                    type="button"
                    onClick={() => setWhyOpen(true)}
                    data-use-in-arc-why
                    className="font-medium text-foreground underline underline-offset-2 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    Why
                  </button>
                </>
              ) : (
                "Arc never uses this account: not when picked, not by agents, no tests or usage checks."
              )}
            </p>

            {inlineWarning && arcUse.warning ? (
              <div
                className="space-y-1.5 rounded-lg border border-[hsl(var(--tone-warning)/0.30)] bg-[hsl(var(--tone-warning)/0.08)] px-3 py-2 text-xs leading-relaxed text-[hsl(var(--tone-warning-fg))]"
                data-use-in-arc-warning
              >
                <p>{arcUse.warning}</p>
                {arcUse.warningLinks && arcUse.warningLinks.urls.length > 0 ? (
                  <p className="flex flex-wrap gap-x-2">
                    <span>{arcUse.warningLinks.label}:</span>
                    {arcUse.warningLinks.urls.map((url) => (
                      <a
                        key={url}
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium underline underline-offset-2 hover:opacity-80"
                      >
                        {displayLinkHost(url)}
                      </a>
                    ))}
                  </p>
                ) : null}
                {checkedLabel ? (
                  <p className="opacity-85" data-use-in-arc-warning-checked-at>
                    Last checked {checkedLabel}
                  </p>
                ) : null}
              </div>
            ) : null}

            {overlapLine ? (
              <p className="text-xs leading-relaxed text-[hsl(var(--tone-warning-fg))]" data-machine-overlap-line>
                {overlapLine}
              </p>
            ) : null}
          </div>

          {routerCopy && (!isOn || routerCopy.routerPaused) ? (
            <div className="space-y-2 border-t border-border pt-2.5" data-router-copy-use-note>
              {!isOn ? (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  The router can still use this account for other apps. Remove it in {routerCopy.routerLabel} to stop that.
                  {routerCopy.managementHref ? (
                    <>
                      {" "}
                      <a
                        href={routerCopy.managementHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-router-copy-open-management
                        className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-2 hover:text-primary"
                      >
                        Open Management
                        <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                      </a>
                    </>
                  ) : null}
                </p>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2">
                {routerCopy.routerPaused ? (
                  <>
                    <span
                      className="inline-flex h-6 items-center gap-1.5 rounded-md border border-[hsl(var(--tone-warning)/0.35)] bg-[hsl(var(--tone-warning)/0.10)] px-2 text-xs font-medium text-[hsl(var(--tone-warning-fg))]"
                      data-paused-in-router-label
                    >
                      Paused in {routerCopy.routerLabel}
                    </span>
                    {routerCopy.onSetRouterPaused ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={routerCopy.pausing || disabled}
                        onClick={() => setRouterConfirmAction("resume")}
                        data-router-resume-btn
                        className="h-8 gap-1.5 rounded-full px-3 text-xs [@media(pointer:coarse)]:min-h-11"
                      >
                        <PlayCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        {routerCopy.pausing ? "Resuming…" : "Resume in router"}
                      </Button>
                    ) : null}
                  </>
                ) : !isOn && routerCopy.onSetRouterPaused ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={routerCopy.pausing || disabled}
                    onClick={() => setRouterConfirmAction("pause")}
                    data-router-pause-btn
                    className="h-8 gap-1.5 rounded-full px-3 text-xs [@media(pointer:coarse)]:min-h-11"
                  >
                    <PauseCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    {routerCopy.pausing ? "Pausing…" : "Pause in the router too"}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      </DetailSection>

      {/* Turning Use in Arc on when a vendor warning or computer overlap applies */}
      <AlertDialog open={confirmOnOpen} onOpenChange={setConfirmOnOpen}>
        <AlertDialogContent data-use-in-arc-confirm>
          <AlertDialogHeader>
            <AlertDialogTitle>Use {accountName} in Arc?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2.5 text-left text-sm text-muted-foreground">
                {arcUse.warning ? <p>{arcUse.warning}</p> : null}
                {overlapLine ? (
                  <p className="font-medium text-foreground" data-use-in-arc-confirm-overlap>
                    {overlapLine}
                  </p>
                ) : null}
                {arcUse.warningLinks && arcUse.warningLinks.urls.length > 0 ? (
                  <p className="flex flex-wrap gap-x-2 text-xs">
                    <span>{arcUse.warningLinks.label}:</span>
                    {arcUse.warningLinks.urls.map((url) => (
                      <a
                        key={url}
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-foreground underline underline-offset-2 hover:text-primary"
                      >
                        {displayLinkHost(url)}
                      </a>
                    ))}
                  </p>
                ) : null}
                {checkedLabel ? (
                  <p className="text-xs text-muted-foreground" data-use-in-arc-checked-at>
                    Last checked: {checkedLabel}
                  </p>
                ) : null}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep off</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmOnOpen(false);
                onChange?.(true);
              }}
            >
              Use in Arc
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* "Why" popup for the full vendor default-off warning */}
      <Dialog open={whyOpen} onOpenChange={setWhyOpen}>
        <DialogContent className="max-w-md" data-use-in-arc-why-dialog>
          <DialogHeader>
            <DialogTitle>Why {accountName} is off by default</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2.5 pt-1 text-left text-sm text-muted-foreground">
                {arcUse.warning ? <p>{arcUse.warning}</p> : null}
                {overlapLine ? <p className="font-medium text-foreground">{overlapLine}</p> : null}
                {arcUse.warningLinks && arcUse.warningLinks.urls.length > 0 ? (
                  <p className="flex flex-wrap gap-x-2 text-xs">
                    <span>{arcUse.warningLinks.label}:</span>
                    {arcUse.warningLinks.urls.map((url) => (
                      <a
                        key={url}
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-foreground underline underline-offset-2 hover:text-primary"
                      >
                        {displayLinkHost(url)}
                      </a>
                    ))}
                  </p>
                ) : null}
                {checkedLabel ? (
                  <p className="text-xs text-muted-foreground">Last checked: {checkedLabel}</p>
                ) : null}
              </div>
            </DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>

      {/* Confirm dialog for "Pause in the router too" / "Resume in router" */}
      {routerCopy ? (
        <AlertDialog
          open={routerConfirmAction !== null}
          onOpenChange={(next) => {
            if (!next) setRouterConfirmAction(null);
          }}
        >
          <AlertDialogContent data-router-pause-confirm>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {routerConfirmAction === "resume"
                  ? `Resume ${accountName} in ${routerCopy.routerLabel}?`
                  : `Pause ${accountName} in ${routerCopy.routerLabel}?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {routerConfirmAction === "resume"
                  ? `This resumes ${accountName} for every app that uses this router, not just Arc.`
                  : `This stops ${accountName} for every app that uses this router, not just Arc. The router still refreshes its sign-in; only removing it in ${routerCopy.routerLabel} stops all contact.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => {
                  const action = routerConfirmAction;
                  setRouterConfirmAction(null);
                  if (action) routerCopy.onSetRouterPaused?.(action === "pause");
                }}
              >
                {routerConfirmAction === "resume" ? "Resume in router" : "Pause in router"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </>
  );
}
