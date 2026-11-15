import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export type StateChipTone = "success" | "warning" | "danger" | "neutral";

/**
 * Opaque tints of the tone pairs with their `-fg` text, as the Fold Community
 * page's status badges wear them, so the words never sit on a translucent
 * fill (ui-tokens). Neutral tints the muted text rather than `--muted`, which
 * is one step from the dark card and vanished there.
 */
const TONE_CLASSES: Record<StateChipTone, string> = {
  success: "bg-[color-mix(in_srgb,hsl(var(--tone-success))_14%,hsl(var(--card)))] text-[hsl(var(--tone-success-fg))]",
  warning: "bg-[color-mix(in_srgb,hsl(var(--tone-warning))_16%,hsl(var(--card)))] text-[hsl(var(--tone-warning-fg))]",
  danger: "bg-[color-mix(in_srgb,hsl(var(--tone-danger))_14%,hsl(var(--card)))] text-[hsl(var(--tone-danger-fg))]",
  neutral: "bg-[color-mix(in_srgb,hsl(var(--muted-foreground))_14%,hsl(var(--card)))] text-muted-foreground",
};

/**
 * A short word for a thing's state or kind beside its name on a Communications
 * page (Ready, Off, Signed): a tone where the state means something, neutral
 * where it only says what the thing is, and an icon or a dot before the word.
 */
export function StateChip({
  tone,
  icon: Icon,
  dot = false,
  title,
  className,
  children,
}: {
  tone: StateChipTone;
  icon?: LucideIcon;
  /** A dot before the word, for a state rather than a kind. */
  dot?: boolean;
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Badge variant="outline" title={title} className={cn("gap-1.5 whitespace-nowrap border-transparent", TONE_CLASSES[tone], className)}>
      {Icon ? <Icon aria-hidden="true" /> : null}
      {dot ? <span className="h-1.5 w-1.5 rounded-full bg-current [corner-shape:round]" aria-hidden="true" /> : null}
      {children}
    </Badge>
  );
}
