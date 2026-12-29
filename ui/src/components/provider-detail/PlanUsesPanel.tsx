import { useEffect, useId, useRef, useState } from "react";
import { PlanSwitch } from "@/components/PlanSwitch";
import { UsedForList, UsedForRowLine } from "@/components/settings/used-for/UsedForRows";
import {
  AUTOMATIC_ENDS_TRIAL,
  billingUsesLine,
  coveredWords,
  HARNESSES_FOLLOW_CHAT,
  LAST_STEP_AUTOMATIC,
  LAST_STEP_SWITCH_ON_FIRST,
  modelsOffWords,
  USED_FOR_WORDS,
  usedForNote,
} from "@/components/settings/used-for/usedForWords";
import { Button } from "@/components/ui/button";
import type { PlanAnswerGiven, UsedForAnswer, UsedForPlaces, UsedForRow } from "@/gateway/accountUsedFor";
import { billingCanCost } from "@/lib/billingPhrase";
import { correctionStarts, movePlan, moveUse, questionStarts, UNTOUCHED_DRAFT, usesOn, type PlanDraft } from "@/lib/planDraft";
import { planWordsFor } from "@/lib/planQuestion";
import type { RoutingKind } from "@/lib/provider-kinds";

const STARTS_ON_PRESS = `Starts when you press “${LAST_STEP_AUTOMATIC}”.`;
// The size and the soft secondary pill of the buttons above it in the window (`AccountActionBar`).
const BUTTON = "h-8 px-3 text-xs shadow-none [@media(pointer:coarse)]:min-h-11";
const SECONDARY_BUTTON = "h-8 bg-card px-3 text-xs text-foreground shadow-surface [@media(pointer:coarse)]:min-h-11";

/** Stores the answer with where every use stands. Rejects with a sentence to show when nothing was saved. */
export type ConfirmPlan = (places: UsedForPlaces, plan: PlanAnswerGiven) => Promise<void>;

export interface PlanUsesPanelProps {
  /** An account whose plan question is open (`planQuestion`), or whose saved answer is being corrected (`planAnswer`). */
  answer: UsedForAnswer;
  /** The uses on now, for a correction: a switch still being saved counts where the person put it. */
  onNow: readonly RoutingKind[];
  accountName: string;
  /** The provider, as its words name it. */
  providerName: string;
  nameOf: (profileId: string) => string | undefined;
  disabled?: boolean;
  onConfirm?: ConfirmPlan;
  /** Leaves a correction, after Cancel or once it is saved. */
  onClose?: () => void;
  /** Search chats by meaning still uses and bills this provider's model below the line on Memory search. */
  meaningIndexUsesEmbedding?: boolean;
}

/**
 * Whether the account is on a plan, and what it is used for with that answer:
 * asked once for an account an agent connected, and opened again by "Change" in
 * Billing. The switches save nothing; a button sends the answer with every use
 * as on or off, because a use left out would have no yes at how it bills now.
 */
export function PlanUsesPanel({
  answer,
  onNow,
  accountName,
  providerName,
  nameOf,
  disabled,
  onConfirm,
  onClose,
  meaningIndexUsesEmbedding,
}: PlanUsesPanelProps) {
  const [draft, setDraft] = useState<PlanDraft>(UNTOUCHED_DRAFT);
  const [saving, setSaving] = useState<"automatic" | "picked" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const switchRef = useRef<HTMLButtonElement | null>(null);
  const noteId = useId();
  const question = answer.planQuestion;
  const saved = question ? undefined : answer.planAnswer;
  const correcting = saved !== undefined;

  // "Change" stands in another column, on a phone further down: bring the question it opened to the person.
  useEffect(() => {
    if (!correcting) return;
    switchRef.current?.focus({ preventScroll: true });
    panelRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [correcting]);

  const terms = question ?? saved;
  if (!terms) return null;

  const onPlan = draft.onPlan ?? saved?.onPlan ?? true;
  const starts = question
    ? questionStarts(question, onPlan)
    : saved
      ? correctionStarts(saved, onNow, onPlan)
      : [];
  const kinds = answer.rows.map((row) => row.kind);
  const on = usesOn(kinds, starts, draft);
  const phrase = onPlan ? terms.on : terms.off;
  const locked = disabled || saving !== null || !onConfirm;

  const noteFor = (row: UsedForRow, isOn: boolean): string => {
    const coveredBy = onPlan ? undefined : terms.coveredBy[row.kind];
    if (!isOn && coveredBy) return coveredWords(row.kind, coveredBy, nameOf);
    if (question) return isOn ? STARTS_ON_PRESS : USED_FOR_WORDS.off;
    // The plan answer changes nothing about the kind's own model switches, so this holds in both positions.
    if (isOn && row.routable && row.modelsOff) return modelsOffWords(row.kind, meaningIndexUsesEmbedding);
    // Away from the saved answer the row's own word on the bill no longer holds, only where the account comes.
    return usedForNote(row, isOn, nameOf, onPlan !== saved?.onPlan, undefined, meaningIndexUsesEmbedding);
  };

  const billingLine =
    on.length > 0 && billingCanCost(phrase) ? billingUsesLine(on.length, phrase === "plan_can_cost_extra") : undefined;
  const trialLine = answer.chatEndsTrial && on.includes("chat") ? AUTOMATIC_ENDS_TRIAL : undefined;
  const line = on.length === 0 ? LAST_STEP_SWITCH_ON_FIRST : [billingLine, trialLine].filter(Boolean).join(" ");

  const confirm = async (which: "automatic" | "picked") => {
    if (!onConfirm) return;
    setSaving(which);
    setError(null);
    try {
      await onConfirm(
        kinds.map((kind) => ({
          kind,
          place: which === "automatic" && on.includes(kind) ? ("routable" as const) : ("not_routable" as const),
        })),
        { accountPlan: onPlan, ...(saved ? { accountPlanWas: saved.onPlan } : {}) },
      );
      setSaving(null);
      onClose?.();
    } catch (err) {
      setSaving(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div ref={panelRef} data-plan-uses={correcting ? "correcting" : "asked"} className="divide-y divide-border">
      <div className="py-3">
        <PlanSwitch
          switchRef={switchRef}
          words={planWordsFor(terms.words, providerName)}
          onPlan={onPlan}
          disabled={locked}
          onChange={(next) => setDraft((prev) => movePlan(prev, next))}
        />
      </div>
      <UsedForList label={`What ${accountName} is used for`}>
        {answer.rows.map((row) => {
          const isOn = on.includes(row.kind);
          return (
            <UsedForRowLine
              key={row.kind}
              row={{ kind: row.kind, phrase }}
              on={isOn}
              note={noteFor(row, isOn)}
              more={row.kind === "chat" && !onPlan && billingCanCost(phrase) ? HARNESSES_FOLLOW_CHAT : undefined}
              accountName={accountName}
              disabled={locked}
              onChange={(next) => setDraft((prev) => moveUse(prev, row.kind, next))}
            />
          );
        })}
      </UsedForList>
      <div className="flex flex-wrap items-center justify-end gap-1.5 py-2.5">
        {/* Keeps its line's height when it is empty, so the buttons stay where they are as the switches move. */}
        <p id={noteId} aria-live="polite" data-plan-uses-line className="min-h-4 w-full text-xs text-muted-foreground">
          {line}
        </p>
        {error ? (
          <p role="alert" className="w-full text-xs text-destructive">
            {error}
          </p>
        ) : null}
        {correcting ? (
          <Button type="button" variant="ghost" className={BUTTON} disabled={saving !== null} onClick={onClose}>
            Cancel
          </Button>
        ) : null}
        <Button type="button" variant="ghost" className={SECONDARY_BUTTON} disabled={locked} onClick={() => void confirm("picked")}>
          {saving === "picked" ? "Saving…" : "Use it only when I pick it"}
        </Button>
        <Button
          type="button"
          className={BUTTON}
          disabled={locked || on.length === 0}
          aria-describedby={line ? noteId : undefined}
          onClick={() => void confirm("automatic")}
        >
          {saving === "automatic" ? "Saving…" : LAST_STEP_AUTOMATIC}
        </Button>
      </div>
    </div>
  );
}
