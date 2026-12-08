import { BillingChip } from "@/components/routing-list/BillingChip";
import { BILLING_MEANINGS } from "@/lib/billingPhrase";
import type { Fact } from "./account-facts";
import { kindsInWords, type BillingLine } from "./billing-lines";
import { DETAIL_CARD, DetailSection, FactRow } from "./DetailSection";

/**
 * How the account bills, in the modal's left column under its usage. It leads
 * with the shared billing chip and phrase (`lib/billingPhrase.ts`), the words
 * the Providers list and every routing page use: one line when every use bills
 * the same way, with what the phrase means, and a line per phrase naming its
 * uses when they differ. Where the page has no phrase for the account (a key
 * from the environment, a caller with no Used for answer), the catalogue's
 * billing note takes the lead row instead. Then the billing facts: whether the
 * operator put the account on a plan, and what the provider reports (rate
 * tier, extra usage, billing type).
 */
export function BillingSection({
  lines,
  note,
  meaning,
  onPlan,
  facts,
}: {
  lines: BillingLine[];
  /** The catalogue's billing note for the provider, shown only when there is no phrase. */
  note?: string;
  /** What the one billing line means, where the account's own words replace the phrase's shared meaning. */
  meaning?: string;
  /** Whether the operator marked this account as on a plan; undefined where the provider asks no such question. */
  onPlan?: boolean;
  facts: Fact[];
}) {
  const noteRow = lines.length === 0 ? note : undefined;
  const planFact: Fact[] = onPlan === undefined ? [] : [{ label: "On a plan", value: onPlan ? "Yes" : "No" }];
  if (lines.length === 0 && !noteRow && planFact.length === 0 && facts.length === 0) return null;
  return (
    <DetailSection title="Billing" description="How each use is paid for.">
      <dl className={DETAIL_CARD} data-provider-billing>
        {lines.map((line) => (
          <div key={line.phrase} className="px-4 py-3">
            <dt className="sr-only">How it bills</dt>
            <dd className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <BillingChip phrase={line.phrase} />
              <span className="text-sm text-muted-foreground">
                {lines.length === 1 ? (meaning ?? BILLING_MEANINGS[line.phrase]) : kindsInWords(line.kinds)}
              </span>
            </dd>
          </div>
        ))}
        {noteRow ? (
          <div className="px-4 py-3">
            <dt className="sr-only">How it bills</dt>
            <dd className="text-sm leading-relaxed text-foreground">{noteRow}</dd>
          </div>
        ) : null}
        {[...planFact, ...facts].map((fact) => (
          <FactRow key={fact.label} fact={fact} />
        ))}
      </dl>
    </DetailSection>
  );
}
