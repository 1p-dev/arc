import { Check, Clock, TriangleAlert, X, type LucideIcon } from "lucide-react";
import { withMutedEscapes } from "@/components/chat/takeOnText";
import { ProviderLogo } from "@/components/ProviderLogo";
import { cn } from "@/lib/utils";
import { turnOnAnsweredWords, type TurnOnAsk, type TurnOnAskReason, type TurnOnAskState } from "./turn-on-ask";

export function TurnOnAskLogo({ ask, className }: { ask: TurnOnAsk; className?: string }) {
  return (
    <ProviderLogo
      providerId={ask.provider}
      name={ask.providerName}
      className={cn("h-5 w-5 rounded-md text-[9px]", className)}
    />
  );
}

/** What stands under the question: what was saved, then who can add to a bill, one account per line. */
export function TurnOnAskBody({ ask }: { ask: TurnOnAsk }) {
  return (
    <>
      <p>{withMutedEscapes(ask.body)}</p>
      {ask.bills.length > 0 ? (
        <div className="mt-1.5" data-turn-on-bills>
          <p className="font-medium text-foreground">
            {ask.bills.length === 1 ? "This can add to your bill:" : "These can add to your bill:"}
          </p>
          <ul>
            {ask.bills.map((bill, index) => (
              <li key={index}>
                <span className="font-medium text-foreground">{withMutedEscapes(bill.account)}:</span>{" "}
                {withMutedEscapes(bill.how)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

const DONE = "text-[hsl(var(--tone-success-fg))]";
const QUIET = "text-muted-foreground";
const ICONS: Record<TurnOnAskState, [LucideIcon, string]> = {
  yes: [Check, QUIET],
  no: [Check, QUIET],
  turned_on: [Check, DONE],
  already_on: [Check, DONE],
  on_account_still_off: [Check, DONE],
  kept_off: [X, QUIET],
  not_turned_on: [X, QUIET],
  unknown: [TriangleAlert, "text-[hsl(var(--tone-warning-fg))]"],
  expired: [Clock, QUIET],
  restarted: [Clock, QUIET],
};

/** The card once it is over: one line that says what happened, never a "No" after a yes. */
export function TurnOnAskAnswered({
  ask,
  outcome,
  reason,
}: {
  ask: TurnOnAsk;
  outcome: TurnOnAskState;
  reason?: TurnOnAskReason;
}) {
  const [Icon, tone] = ICONS[outcome];
  const { lead, rest } = turnOnAnsweredWords(ask, outcome, reason);
  return (
    <p
      role="status"
      data-turn-on-ask={outcome}
      className="my-1.5 flex items-start gap-1.5 text-xs text-muted-foreground"
    >
      <Icon aria-hidden className={cn("mt-px h-3.5 w-3.5 shrink-0", tone)} />
      <span className="min-w-0 break-words">
        <span className="font-medium text-foreground/80">{withMutedEscapes(lead)}</span>
        {rest ? <> {withMutedEscapes(rest)}</> : null}
      </span>
    </p>
  );
}
