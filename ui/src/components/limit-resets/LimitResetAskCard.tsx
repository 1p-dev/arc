import { Check, TriangleAlert, X, type LucideIcon } from "lucide-react";
import { withMutedEscapes } from "@/components/chat/takeOnText";
import { ProviderLogo } from "@/components/ProviderLogo";
import { providerDisplayName } from "@/lib/provider-display";
import { cn } from "@/lib/utils";
import type { LimitResetAsk, LimitResetAskOutcome } from "./limit-reset-ask";
import { ROUTER_PAUSE_WORDS } from "./limit-reset-words";
import { LimitResetFacts } from "./LimitResetFacts";

export function LimitResetAskLogo({ ask, className }: { ask: LimitResetAsk; className?: string }) {
  return (
    <ProviderLogo
      providerId={ask.provider}
      name={providerDisplayName(ask.provider)}
      className={cn("h-5 w-5 rounded-md text-[9px]", className)}
    />
  );
}

/** What the ask is about: the agent's reason, the same facts the operator's own confirm shows, and what a yes covers. */
export function LimitResetAskBody({ ask, now }: { ask: LimitResetAsk; now: number }) {
  const terms = ask.termsAt(now);
  return (
    <>
      {ask.reason ? <p className="mt-0.5 text-[11px] text-muted-foreground">{withMutedEscapes(ask.reason)}</p> : null}
      <div className="mt-1.5">
        <LimitResetFacts terms={terms} now={now} className="px-3 py-1.5 dark:bg-background" />
      </div>
      <p className="mt-1.5 text-[11px] text-muted-foreground">
        <span className="font-medium text-foreground">This can't be undone.</span>
        {terms.behindRouter ? ` ${ROUTER_PAUSE_WORDS}` : null} Your yes covers this one reset. An agent asks again every
        time.
      </p>
    </>
  );
}

const DONE = "text-[hsl(var(--tone-success-fg))]";
const QUIET = "text-muted-foreground";

/** `yes`: approved, and what came of it isn't told yet. `answered`: the entry doesn't say how it ended. */
const LINES: Record<
  Exclude<LimitResetAskOutcome, "expired"> | "yes" | "answered",
  [LucideIcon, string, string, string]
> = {
  yes: [Check, DONE, "Approved", ""],
  used: [Check, DONE, "Used", ""],
  not_used: [X, QUIET, "Not used", ". It couldn't be used after your yes."],
  unknown: [
    TriangleAlert,
    "text-[hsl(var(--tone-warning-fg))]",
    "Not confirmed",
    ". It may have been used: check the account in Accounts.",
  ],
  declined: [X, QUIET, "Not now", ""],
  answered: [Check, QUIET, "Answered", ". The agent was told what came of it."],
};

/** The card once it has been answered: one line. A yes whose reset wasn't used never reads as a no. */
export function LimitResetAskAnswered({
  account,
  outcome,
}: {
  /** Left out where the entry doesn't name it. */
  account?: string;
  outcome: keyof typeof LINES;
}) {
  const [Icon, tone, label, after] = LINES[outcome];
  return (
    <p
      role="status"
      data-limit-reset-ask={outcome}
      className="my-1.5 flex items-start gap-1.5 text-xs text-muted-foreground"
    >
      <Icon aria-hidden className={cn("mt-px h-3.5 w-3.5 shrink-0", tone)} />
      <span className="min-w-0">
        <span className="font-medium text-foreground/80">{label}:</span> a limit reset
        {account ? ` on ${account}` : null}
        {after}
      </span>
    </p>
  );
}
