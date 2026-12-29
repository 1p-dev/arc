import { AlertTriangle } from "lucide-react";
import { describeExtraUsage, type ProviderUsageSnapshot } from "@/gateway/providerUsage";

/**
 * The extra-usage line for ONE account, shown under that account's usage
 * windows on every panel that renders them.
 *
 * The wording and the three states come from `describeExtraUsage`, so the
 * header popover, the provider detail modal, the model info modal and the chat
 * usage panel cannot drift apart. Nothing renders when the account has no
 * extra usage: absent data is not a claim.
 *
 * Spending real money deserves the amber glyph -- the quiet state (credits on
 * but nothing drawing on them) deliberately does not get one, because a warning
 * the user cannot act on is noise.
 */
export function ExtraUsageRow({
  snapshot,
  className,
}: {
  snapshot: Pick<ProviderUsageSnapshot, "windows" | "extraUsage"> | undefined | null;
  className?: string;
}) {
  const notice = describeExtraUsage(snapshot);
  if (!notice) return null;

  const tone =
    notice.tone === "error"
      ? "text-destructive"
      : notice.tone === "warning"
        ? "text-[hsl(var(--tone-warning-fg))]"
        : "text-muted-foreground";

  return (
    <p className={`flex items-start gap-1.5 text-[11px] ${tone} ${className ?? ""}`}>
      {notice.tone === "warning" && <AlertTriangle aria-hidden="true" className="mt-0.5 h-3 w-3 shrink-0" />}
      <span>{notice.text}</span>
    </p>
  );
}
