import { cn } from "@/lib/utils";

/**
 * A tint of the muted text, not an opaque tone, so the placeholder is one
 * step off whatever it sits on: the page, a card, a panel, a dialog or the
 * sidebar, in both themes. The opaque `--muted` it wore before is the card's
 * own tone in dark (1.0:1) and vanished on every card. It holds no text, so
 * the translucency breaks no rule (dev-skills/ui-surfaces).
 */
function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("animate-pulse rounded-xl bg-muted-foreground/[0.16]", className)} {...props} />;
}

export { Skeleton };
