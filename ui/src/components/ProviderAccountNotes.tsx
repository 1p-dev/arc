import type { ProviderAccountNotes } from "@/lib/providerConnectCards";

/**
 * A provider's terms and billing notes from its catalogue file, as plain text:
 * on the connect card, before a key is saved, and on the provider panel. With
 * `onPlan`, and a provider whose accounts can be on a plan, it also says which
 * this account is.
 */
export function ProviderAccountNotesBox({ notes, onPlan }: { notes?: ProviderAccountNotes; onPlan?: boolean }) {
  const planAnswer = notes?.accountPlan && onPlan !== undefined;
  if (!notes?.termsNote && !notes?.billingNote && !planAnswer) return null;
  return (
    <div
      className="space-y-1.5 rounded-lg border border-border px-3.5 py-3 text-xs leading-relaxed text-muted-foreground"
      data-provider-account-notes
    >
      {notes.termsNote && (
        <p>
          <span className="font-medium text-foreground">Terms: </span>
          {notes.termsNote}
        </p>
      )}
      {notes.billingNote && (
        <p>
          <span className="font-medium text-foreground">Billing: </span>
          {notes.billingNote}
        </p>
      )}
      {planAnswer && (
        <p>
          <span className="font-medium text-foreground">On a plan: </span>
          {onPlan ? "yes" : "no"}
        </p>
      )}
    </div>
  );
}
