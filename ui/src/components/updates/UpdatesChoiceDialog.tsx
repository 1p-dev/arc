import { AlertCircle, Loader2, Lock, X } from "lucide-react";
import { useState } from "react";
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
import { Notice, NoticeText } from "@/components/ui/notice";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { ScrollingWindow } from "@/components/ui/ScrollingWindow";
import type {
  SetUpdatePolicyParams,
  UpdateChoiceMode,
  UpdatesCallResult,
  UpdatesStatusSnapshot,
} from "@/gateway/updatesApi";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { cn } from "@/lib/utils";
import { usesComposeUpgradeCommand } from "./updates-copy";

type Phase1ArcChoice = "notify" | "off";

interface ChoiceOption<Value extends string> {
  value: Value;
  title: string;
  help: string;
}

function initialModelsChoice(status: UpdatesStatusSnapshot): UpdateChoiceMode {
  if (status.policy.modelsLockedByEnv) return "off";
  return status.policy.configuredModels ?? "auto";
}

function initialArcChoice(status: UpdatesStatusSnapshot): Phase1ArcChoice {
  return status.policy.configuredArc === "off" ? "off" : "notify";
}

/**
 * Dialog 1: "Choose how Arc checks for updates" (Phase 1).
 *
 * Closing with `×` or Escape leaves the choice unset (models keep updating
 * automatically unless env-locked). Only "Turn both off" (or selecting Off for
 * both and clicking "Save choices") turns both off. A choice that could not be
 * saved never looks saved.
 */
export function UpdatesChoiceDialog({
  open,
  onOpenChange,
  status,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  status: UpdatesStatusSnapshot;
  onSave: (params: SetUpdatePolicyParams) => Promise<UpdatesCallResult<UpdatesStatusSnapshot>>;
}) {
  const [wasOpen, setWasOpen] = useState(open);
  const [modelsChoice, setModelsChoice] = useState<UpdateChoiceMode>(() => initialModelsChoice(status));
  const [arcChoice, setArcChoice] = useState<Phase1ArcChoice>(() => initialArcChoice(status));
  const [submitting, setSubmitting] = useState<"save" | "keep-off" | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Reset draft selections in the same commit when the dialog opens so no stale frame flashes.
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setModelsChoice(initialModelsChoice(status));
      setArcChoice(initialArcChoice(status));
      setSubmitting(null);
      setError(null);
    }
  }

  const showSpinner = useDelayedTrue(submitting !== null, LOADER_DELAY_MS);
  const busy = submitting !== null;
  const cachedList = status.currentModelsSource === "cache";

  const modelsOptions: ReadonlyArray<ChoiceOption<UpdateChoiceMode>> = [
    {
      value: "auto",
      title: "Update automatically",
      help: "Downloads signed model updates in the background and applies them with no restart.",
    },
    {
      value: "notify",
      title: "Tell me first",
      help: "Puts a notice in your Inbox when new models arrive, so you can review and apply them yourself.",
    },
    {
      value: "off",
      title: "Off",
      help: cachedList
        ? "Stay on the model list you have now."
        : "Stay on the model list shipped with this version of Arc.",
    },
  ];

  const arcOptions: ReadonlyArray<ChoiceOption<Phase1ArcChoice>> = [
    {
      value: "notify",
      title: "Tell me first",
      help: usesComposeUpgradeCommand(status)
        ? "Puts a notice in your Inbox when a new version is out, with what changed and how to update. Also brings you notices from 1p."
        : "Puts a notice in your Inbox when a new version is out, with what changed. Also brings you notices from 1p.",
    },
    {
      value: "off",
      title: "Off",
      help: "No checks for new versions, and no notices from 1p.",
    },
  ];

  const submit = async (kind: "save" | "keep-off") => {
    if (busy) return;
    setSubmitting(kind);
    setError(null);
    const params: SetUpdatePolicyParams =
      kind === "keep-off"
        ? { keepBothOff: true }
        : {
            arc: arcChoice,
            models: status.policy.modelsLockedByEnv ? "off" : modelsChoice,
          };
    const result = await onSave(params);
    setSubmitting(null);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    onOpenChange(false);
    const bothOff = kind === "keep-off" || (params.arc === "off" && params.models === "off");
    toast.success(bothOff ? "Update checks turned off." : "Update settings saved.");
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent
        showCloseButton={false}
        data-updates-choice-dialog=""
        className="flex max-h-[min(92vh,calc(100dvh-2rem))] w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden rounded-2xl border-border bg-card p-0 shadow-floating [--window-ground:var(--card)] sm:max-w-[540px]"
      >
        <ScrollingWindow
          className="grid content-start gap-3 p-4 [--window-band:3.5rem] sm:gap-4 sm:p-6 sm:[--window-band:4.5rem]"
          close={
            <DialogClose asChild>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                disabled={busy}
                aria-label="Close without choosing"
                title="Close without choosing"
                className="absolute right-3 top-3 h-8 w-8 text-muted-foreground hover:text-foreground after:absolute after:-inset-2 after:content-[''] sm:right-5 sm:top-5 sm:after:hidden [&_svg]:size-4"
              >
                <X aria-hidden="true" />
              </Button>
            </DialogClose>
          }
        >
          <DialogHeader className="space-y-1.5 pr-11 text-left">
            <DialogTitle className="text-base font-semibold leading-snug tracking-tight text-foreground sm:text-lg">
              Choose how Arc checks for updates
            </DialogTitle>
            <DialogDescription className="text-xs leading-relaxed text-muted-foreground sm:text-sm">
              New versions of Arc and notices from 1p wait until you choose. You can change this any time in Admin → Runtime.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
              <span id="updates-choice-models-label" className="text-sm font-semibold text-foreground">
                New models
              </span>
              <span className="text-xs text-muted-foreground">New models, prices &amp; retirements</span>
            </div>
            {status.policy.modelsLockedByEnv ? (
              <div className="rounded-xl border border-border bg-background px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
                Turned off by <code className="font-mono text-foreground">PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off</code>{" "}
                in this installation&apos;s environment.
              </div>
            ) : (
              <RadioGroup
                aria-labelledby="updates-choice-models-label"
                value={modelsChoice}
                disabled={busy}
                onValueChange={(value) => {
                  if (value === "auto" || value === "notify" || value === "off") {
                    setModelsChoice(value);
                  }
                }}
                className="gap-0 divide-y divide-border overflow-hidden rounded-xl border border-border bg-background"
              >
                {modelsOptions.map((option) => {
                  const selected = modelsChoice === option.value;
                  const itemId = `updates-choice-models-${option.value}`;
                  const titleId = `${itemId}-title`;
                  const helpId = `${itemId}-help`;
                  return (
                    <label
                      key={option.value}
                      htmlFor={itemId}
                      className={cn(
                        "flex cursor-pointer items-start gap-3 px-3.5 py-2 transition-colors sm:py-2.5",
                        selected ? "bg-card" : "hover:bg-muted/40",
                        busy && "cursor-not-allowed opacity-70",
                      )}
                    >
                      <RadioGroupItem
                        id={itemId}
                        value={option.value}
                        aria-labelledby={titleId}
                        aria-describedby={helpId}
                        className="mt-0.5 shrink-0"
                      />
                      <span className="min-w-0 flex-1">
                        <span id={titleId} className="block text-sm font-medium leading-snug text-foreground">
                          {option.title}
                        </span>
                        <span id={helpId} className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                          {option.help}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </RadioGroup>
            )}
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
              <span id="updates-choice-arc-label" className="text-sm font-semibold text-foreground">
                New versions of Arc
              </span>
              <span className="text-xs text-muted-foreground">Releases &amp; notices from 1p</span>
            </div>
            <RadioGroup
              aria-labelledby="updates-choice-arc-label"
              value={arcChoice}
              disabled={busy}
              onValueChange={(value) => {
                if (value === "notify" || value === "off") {
                  setArcChoice(value);
                }
              }}
              className="gap-0 divide-y divide-border overflow-hidden rounded-xl border border-border bg-background"
            >
              {arcOptions.map((option) => {
                const selected = arcChoice === option.value;
                const itemId = `updates-choice-arc-${option.value}`;
                const titleId = `${itemId}-title`;
                const helpId = `${itemId}-help`;
                return (
                  <label
                    key={option.value}
                    htmlFor={itemId}
                    className={cn(
                      "flex cursor-pointer items-start gap-3 px-3.5 py-2 transition-colors sm:py-2.5",
                      selected ? "bg-card" : "hover:bg-muted/40",
                      busy && "cursor-not-allowed opacity-70",
                    )}
                  >
                    <RadioGroupItem
                      id={itemId}
                      value={option.value}
                      aria-labelledby={titleId}
                      aria-describedby={helpId}
                      className="mt-0.5 shrink-0"
                    />
                    <span className="min-w-0 flex-1">
                      <span id={titleId} className="block text-sm font-medium leading-snug text-foreground">
                        {option.title}
                      </span>
                      <span id={helpId} className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                        {option.help}
                      </span>
                    </span>
                  </label>
                );
              })}
            </RadioGroup>
          </div>

          <div className="flex items-start gap-2.5 rounded-xl bg-muted/70 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>
              Checks fetch signed public files from <code className="font-mono text-foreground">updates.1p.dev</code>{" "}
              and <code className="font-mono text-foreground">models.1p.dev</code>. No personal data or install ID is
              sent.
            </span>
          </div>
        </ScrollingWindow>

        <div
          data-updates-choice-footer=""
          className="shrink-0 space-y-3 border-t border-border bg-card px-4 py-3 sm:px-6 sm:py-4"
        >
          {error ? (
            <Notice tone="danger" accent role="alert">
              <AlertCircle aria-hidden="true" />
              <NoticeText>{error}</NoticeText>
            </Notice>
          ) : null}

          <DialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between sm:space-x-0">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              className="h-11 w-full sm:h-9 sm:w-auto"
              onClick={() => void submit("keep-off")}
            >
              {submitting === "keep-off" && showSpinner ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : null}
              Turn both off
            </Button>
            <Button
              type="button"
              disabled={busy}
              className="h-11 w-full sm:h-9 sm:w-auto"
              onClick={() => void submit("save")}
            >
              {submitting === "save" && showSpinner ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : null}
              {submitting === "save" && showSpinner ? "Saving…" : "Save choices"}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
