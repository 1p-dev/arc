import { ACCOUNT_KIND_LABELS, accountKindTitle, type AccountKind } from "@/lib/accountKind";
import { cn } from "@/lib/utils";

/**
 * The account's kind beside a provider or account name: "API", "Subscription"
 * or "Included" (lib/accountKind.ts, the UI copy of the runtime canon). Small
 * and quiet on purpose, in the muted tag the admin model lists use for
 * "Default", one neutral tone for all three words: it says what an account IS,
 * and a picker is no place for a loud badge. The tooltip says what the word
 * means. Renders nothing when the kind is unknown (a provider the catalogue has
 * no file for).
 */
export function AccountKindLabel({ kind, className }: { kind: AccountKind | undefined; className?: string }) {
  if (!kind) return null;
  return (
    <span
      data-account-kind={kind}
      title={accountKindTitle(kind)}
      className={cn(
        "shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold leading-none text-muted-foreground",
        className,
      )}
    >
      {ACCOUNT_KIND_LABELS[kind]}
    </span>
  );
}
