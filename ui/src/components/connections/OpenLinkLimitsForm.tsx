import { useId, useState } from "react";
import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  A2A_OPEN_GUARDS_BEFORE_OPENING,
  describeA2aOpenBusinessLimits,
  type A2aOpenBusinessCaps,
} from "@/lib/a2a-open";

/**
 * The three questions an operator is asked before a link is opened, and the
 * same three when they change a live one.
 *
 * THE QUESTIONS ARE THE RULING. "the skill for sandboxed agents should ask if
 * the users want that kind of limit protection first, maybe they don't -
 * imagine a customer gets cut off because of an arbitrrary limit during a sales
 * call!" (operator, 2026-09-20). So nothing is filled in for them: an empty box
 * is no limit, which is what an unanswered question honestly means, and the
 * summary underneath says what that comes to in the runtime's own words before
 * anything is clicked.
 *
 * An agent asks the same three through the platform skill and opens the link
 * with the answers. This form exists so a person who would rather do it
 * themselves reads the identical sentences.
 */
export type OpenLinkLimits = {
  dailyAllowance: number | null;
  turnsPerConversation: number | null;
  retentionDays: number | null;
};

export const NO_LIMITS: OpenLinkLimits = {
  dailyAllowance: null,
  turnsPerConversation: null,
  retentionDays: null,
};

const QUESTIONS: ReadonlyArray<{
  key: keyof OpenLinkLimits;
  label: string;
  hint: string;
  unit: string;
}> = [
  {
    key: "dailyAllowance",
    label: "Turns a day",
    hint: "Spending protection. Leave it empty and the link answers as much as it is asked to.",
    unit: "turns",
  },
  {
    key: "turnsPerConversation",
    label: "Turns in one conversation",
    hint: "Leave it empty and a conversation runs as long as it needs to, which is what a sales call needs.",
    unit: "turns",
  },
  {
    key: "retentionDays",
    label: "Days a visitor's chat is kept",
    hint: "Leave it empty and you keep them until you delete them.",
    unit: "days",
  },
];

export function OpenLinkLimitsForm({
  value,
  onChange,
  onSubmit,
  submitLabel,
  busy,
  children,
}: {
  value: OpenLinkLimits;
  onChange: (next: OpenLinkLimits) => void;
  onSubmit: () => void;
  submitLabel: string;
  busy: boolean;
  /** Anything the caller wants between the summary and the button. */
  children?: React.ReactNode;
}) {
  const baseId = useId();
  const summary = describeA2aOpenBusinessLimits(value as A2aOpenBusinessCaps);

  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-3">
        {QUESTIONS.map((question) => (
          <div key={question.key} className="space-y-1">
            <Label htmlFor={`${baseId}-${question.key}`} className="text-[11px] font-medium text-foreground">
              {question.label}
            </Label>
            <Input
              id={`${baseId}-${question.key}`}
              type="number"
              inputMode="numeric"
              min={1}
              value={value[question.key] ?? ""}
              onChange={(event) => onChange({ ...value, [question.key]: parseLimit(event.target.value) })}
              placeholder="No limit"
              aria-describedby={`${baseId}-${question.key}-hint`}
              disabled={busy}
              className="h-11 w-full text-xs sm:h-8"
            />
            <p id={`${baseId}-${question.key}-hint`} className="text-[11px] text-muted-foreground">
              {question.hint}
            </p>
          </div>
        ))}
      </div>

      {/* SAID BEFORE THE CLICK, in the words `runtime/src/a2a/open/limits.ts`
          owns, so this reads the same as the notice the operator gets in their
          chat and the answer their agent gets from the tool. The "off" half is
          the half that matters: it is where the retention sentence appears. */}
      <div className="rounded-lg border border-border bg-muted/30 p-3 text-[11px] text-muted-foreground" role="status">
        <p className="text-foreground">
          {summary.on.length > 0 ? `Limits you chose: ${summary.on.join("; ")}.` : "You chose no limits."}
        </p>
        {summary.off.length > 0 ? <p className="mt-1">Off: {summary.off.join("; ")}.</p> : null}
        <p className="mt-1">{A2A_OPEN_GUARDS_BEFORE_OPENING}</p>
      </div>

      {children}

      <div className="flex justify-end">
        <Button size="sm" className="h-11 shrink-0 text-xs sm:h-8" disabled={busy} onClick={onSubmit}>
          {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
          {submitLabel}
        </Button>
      </div>
    </div>
  );
}

/**
 * An empty box is no limit, and so is anything that is not a whole number above
 * zero.
 *
 * Deliberately not "fall back to what was there": a person clearing a box has
 * said they want the limit off, and a form that silently kept the old number
 * would open a link on terms they had just removed. The runtime refuses a zero
 * or a negative anyway, so parsing one to null keeps the page and the server
 * agreeing rather than sending something that comes back as a refusal.
 */
function parseLimit(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  return parsed;
}
