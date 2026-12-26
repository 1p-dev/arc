import { formatLocalDateTime } from "@/lib/duration";
import { cn } from "@/lib/utils";
import { ownRefillFact, refillsFact, resetFact } from "./limit-reset-words";

export type LimitResetTerms = {
  accountName: string;
  /** The service and its plan. */
  plan?: string;
  resetLabel?: string;
  /** How many resets the account has, this one included. */
  count: number;
  /** Empty when the provider doesn't say. */
  refills: ReadonlyArray<{ label: string; usedPercent?: number }>;
  /** Epoch ms; absent when the provider gives no expiry. */
  expiresAt?: number;
  /** The full limit that comes back by itself, and when. */
  ownRefill?: { label: string; at: number };
  /** Behind a router, whose own pause is lifted with the reset. */
  behindRouter?: boolean;
};

/**
 * What using a reset means, as one small table. The operator's own confirm and the card an agent's ask raises both
 * draw it, so the same yes reads the same wherever it is asked.
 */
export function LimitResetFacts({
  terms,
  now,
  className,
}: {
  terms: LimitResetTerms;
  now: number;
  className?: string;
}) {
  const facts: Array<[term: string, value: string]> = [
    ["Account", terms.plan ? `${terms.accountName} (${terms.plan})` : terms.accountName],
    ["Reset", resetFact(terms.resetLabel, terms.count)],
    ["Refills", refillsFact(terms.refills)],
    ["Expires", terms.expiresAt === undefined ? "No expiry date" : formatLocalDateTime(terms.expiresAt)],
    ...(terms.ownRefill ? [["Without it", ownRefillFact(terms.ownRefill, now)] as [string, string]] : []),
  ];
  return (
    <dl data-limit-reset-facts className={cn("rounded-[12px] bg-muted px-3.5 py-2", className)}>
      {facts.map(([term, value]) => (
        <div
          key={term}
          className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 py-1 text-sm sm:grid-cols-[8rem_minmax(0,1fr)]"
        >
          <dt className="text-muted-foreground">{term}</dt>
          <dd className="min-w-0 break-words text-foreground">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
