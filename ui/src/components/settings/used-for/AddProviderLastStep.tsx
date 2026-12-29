import { useEffect, useMemo, useState, type ReactNode } from "react";
import { QuietScroller } from "@/components/QuietScroller";
import { FRAME_SCROLLER } from "@/components/add-account/frame";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import {
  confirmUsedFor,
  placesFromSwitches,
  placesPickedOnly,
  readUsedFor,
  rowsWithKindsFirst,
  stepSwitchStartsOn,
  type UsedForAnswer,
  type UsedForGateway,
  type UsedForRow,
} from "@/gateway/accountUsedFor";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import type { RoutingKind } from "@/lib/provider-kinds";
import { UsedForList, UsedForRowLine } from "./UsedForRows";
import {
  LAST_STEP_AUTOMATIC,
  LAST_STEP_KEY_UNCHECKED,
  LAST_STEP_SWITCH_ON_FIRST,
  lastStepBillingLine,
  lastStepEndsTrial,
  lastStepNothingOn,
  lastStepPerUseWhy,
  lastStepTitle,
  usedForNote,
} from "./usedForWords";

/**
 * The last step of adding a provider (routing experience, section 05, frame 2):
 * once the key or the sign-in is accepted, what the account will be used for,
 * kind by kind, each with how it bills and a switch set by the default.
 *
 * Nothing that can bill is used before the operator confirms: the page
 * connects with `holdBillingUses`, so the runtime holds every such use off
 * until this step is confirmed. "Use automatically" (always its words) makes
 * the uses switched on automatic, and waits while every use is off; "Use it only when I
 * pick it" writes every use that can bill as only when picked; and a line above
 * the buttons says how many uses will bill. Closing the dialog writes nothing,
 * so the held uses stay off and the account's row offers this step again.
 */

type Switches = Partial<Record<RoutingKind, boolean>>;

function startingSwitches(rows: readonly UsedForRow[]): Switches {
  return Object.fromEntries(rows.map((row) => [row.kind, stepSwitchStartsOn(row)]));
}

export interface AddProviderLastStepProps {
  gateway: UsedForGateway;
  profileId: string;
  /** The account as the page names it ("OpenAI API key"). */
  accountName: string;
  /** The key was entered just before this step, so nobody can have tested it: the step says when nothing checked it. */
  keyJustAdded?: boolean;
  /** The step was confirmed, or there was nothing to confirm. */
  onFinished: () => void;
  /** Names an account the runtime says covers a kind ("Claude"). */
  nameOf?: (profileId: string) => string | undefined;
  /** The kinds to list first: what the page the dialog was opened from is about. */
  firstKinds?: readonly RoutingKind[];
  /** The dialog's close button, beside the title. */
  close?: ReactNode;
}

export function AddProviderLastStep({ gateway, profileId, accountName, keyJustAdded = false, onFinished, nameOf, firstKinds, close }: AddProviderLastStepProps) {
  const [answer, setAnswer] = useState<UsedForAnswer | null | undefined>(undefined);
  const [on, setOn] = useState<Switches>({});
  const [saving, setSaving] = useState<"done" | "picked" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const showSkeleton = useDelayedTrue(answer === undefined, LOADER_DELAY_MS);

  useEffect(() => {
    let live = true;
    readUsedFor(gateway, profileId)
      .then((read) => {
        if (!live) return;
        setAnswer(read ?? null);
        if (read) setOn(startingSwitches(read.rows));
      })
      .catch(() => {
        if (live) setAnswer(null);
      });
    return () => {
      live = false;
    };
  }, [gateway, profileId]);

  const rows = useMemo(() => rowsWithKindsFirst(answer?.rows ?? [], firstKinds), [answer, firstKinds]);
  const canBill = rows.some((row) => row.canBill);
  const perUse = rows.some((row) => row.canBill && row.phrase === "pay_per_use");
  // What the primary button lets bill, said above it where the button used to count it.
  const billingLine = lastStepBillingLine(rows, on);
  // Beside the free trial, what the primary button ends: said there too, before it is pressed.
  const endsTrialLine = lastStepEndsTrial(rows, on);
  // With every use switched off the button would make nothing automatic: it waits, and says so where the count is.
  const nothingOn = lastStepNothingOn(rows, on);
  const noteId = `last-step-note-${profileId}`;

  const confirm = async (which: "done" | "picked") => {
    setSaving(which);
    setError(null);
    try {
      await confirmUsedFor(gateway, profileId, which === "done" ? placesFromSwitches(rows, on) : placesPickedOnly(rows, on));
      onFinished();
    } catch (err) {
      setSaving(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    // A header, a body that scrolls and a footer pinned at the foot of the frame (ui-motion: the action row never
    // moves), each inset by the frame's gutter (`--add-account-gutter`, 1.5rem where nothing sets it).
    <div className="flex min-h-0 flex-1 flex-col" data-last-step={profileId}>
      <div className="flex shrink-0 items-start justify-between gap-4 px-[var(--add-account-gutter,1.5rem)] pt-5">
        <DialogHeader className="min-w-0 space-y-2 text-left">
          <DialogTitle className="text-xl font-semibold leading-8">{lastStepTitle(accountName, answer)}</DialogTitle>
          <DialogDescription asChild>
            <div className="space-y-1.5 text-sm text-muted-foreground">
              {keyJustAdded && answer?.keyUnchecked ? <p data-last-step-key-unchecked>{LAST_STEP_KEY_UNCHECKED}</p> : null}
              <p>Here is what it will be used for.</p>
              {canBill && answer?.stepOpen ? (
                <p>
                  Arc only uses by itself what you already pay for.{" "}
                  {perUse
                    ? lastStepPerUseWhy(rows)
                    : "Nothing here that can add to a bill is used until you choose below."}
                </p>
              ) : canBill ? (
                // An account added before (the same key again): its uses are where they stood, and those on are in use now.
                <p>Uses switched on here are in use now. Anything that can add to a bill says so.</p>
              ) : null}
            </div>
          </DialogDescription>
        </DialogHeader>
        {close}
      </div>
      <QuietScroller frameClassName="flex-1" className={`space-y-4 px-[var(--add-account-gutter,1.5rem)] py-5 ${FRAME_SCROLLER}`}>
        {answer === undefined ? (
          <div aria-busy="true" className="min-h-32 space-y-2">
            {showSkeleton ? (
              <>
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
              </>
            ) : null}
          </div>
        ) : answer === null ? (
          <p role="alert" className="text-sm text-muted-foreground">
            Arc could not say what this account will be used for. Anything that can bill stays off, and the
            account's row offers this step again.
          </p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Arc has nothing to choose for this account: it is used when you pick one of its models.
          </p>
        ) : (
          <UsedForList label={`What ${accountName} will be used for`}>
            {rows.map((row) => (
              <UsedForRowLine
                key={row.kind}
                row={row}
                on={on[row.kind] === true}
                accountName={accountName}
                note={usedForNote(row, on[row.kind] === true, nameOf ?? (() => undefined), true)}
                disabled={saving !== null}
                onChange={(next) => setOn((prev) => ({ ...prev, [row.kind]: next }))}
              />
            ))}
          </UsedForList>
        )}

        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </QuietScroller>

      {nothingOn || billingLine || endsTrialLine ? (
        <p id={noteId} aria-live="polite" className="shrink-0 px-[var(--add-account-gutter,1.5rem)] pb-3 text-sm text-muted-foreground">
          {nothingOn ? LAST_STEP_SWITCH_ON_FIRST : [billingLine, endsTrialLine].filter(Boolean).join(" ")}
        </p>
      ) : null}
      <DialogFooter className="shrink-0 gap-2 px-[var(--add-account-gutter,1.5rem)] pb-5 pt-1 sm:gap-0">
        {canBill ? (
          <Button type="button" variant="outline" className="[@media(pointer:coarse)]:min-h-11" disabled={saving !== null || !answer} onClick={() => void confirm("picked")}>
            {saving === "picked" ? "Saving…" : "Use it only when I pick it"}
          </Button>
        ) : null}
        <Button
          type="button"
          className="[@media(pointer:coarse)]:min-h-11"
          disabled={saving !== null || answer === undefined || nothingOn}
          aria-describedby={nothingOn || endsTrialLine ? noteId : undefined}
          onClick={() => (answer ? void confirm("done") : onFinished())}
        >
          {saving === "done" ? "Saving…" : LAST_STEP_AUTOMATIC}
        </Button>
      </DialogFooter>
    </div>
  );
}
