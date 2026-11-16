import { useId, type ReactNode } from "react";
import type { PurposeListRow } from "@/gateway/modelPurposesApi";
import { BILLING_LABELS } from "@/lib/billingPhrase";
import { rowBilling } from "./kind-rows";
import { listRowProviderTitle } from "./purposes";

/** "gpt-image-2 on ChatGPT", or the name alone when the row is a provider. */
function rowLabel(row: PurposeListRow): string {
  const title = listRowProviderTitle(row);
  return title === row.name ? row.name : `${row.name} on ${title}`;
}

function billingWords(row: PurposeListRow): string | undefined {
  const phrase = rowBilling(row);
  return phrase ? BILLING_LABELS[phrase].toLowerCase() : undefined;
}

/**
 * "Right now" at the top of a kind's page (the routing experience, section 05):
 * what would answer if a call came now, and what takes over when it cannot.
 * It is the runtime's order read as it is, the first rows of the upper list
 * that can serve, so the page never works it out another way.
 */
export function RightNow({
  serving,
  empty,
  children,
}: {
  serving: PurposeListRow[];
  empty?: ReactNode;
  /** What a page adds under the answer: the Voice Models tabs name the agents the list does not decide for. */
  children?: ReactNode;
}) {
  const [first, next] = serving;
  const id = useId();
  return (
    <div
      role="group"
      aria-labelledby={id}
      data-right-now={first?.key ?? "none"}
      className="flex flex-wrap gap-x-6 gap-y-1 text-sm"
    >
      <h3 id={id} className="w-24 shrink-0 font-semibold text-foreground">
        Right now
      </h3>
      <div className="min-w-[min(100%,16rem)] flex-1 space-y-0.5">
        {first ? (
          <>
            <p className="text-foreground">
              <span className="font-medium">{rowLabel(first)}</span>
              {billingWords(first) ? <span className="text-muted-foreground">, {billingWords(first)}</span> : null}.
            </p>
            <p className="text-muted-foreground">
              {next ? <>If it cannot serve: {rowLabel(next)}.</> : <>Nothing takes over if it cannot serve.</>}
            </p>
          </>
        ) : (
          <p className="text-muted-foreground">
            {empty ?? "Nothing answers: no row used automatically can serve. Move one up, or add an account."}
          </p>
        )}
        {children}
      </div>
    </div>
  );
}
