/**
 * Shared Inbox priority marker used by the Unified Inbox list/entry and the shell bell / org panels.
 *
 * Keeps priority encoding consistent across Arc:
 * - Urgent (`urgency === "urgent"` or legacy `"critical"`): Lucide `TriangleAlert` on a soft danger squircle (wins over High in compact slots).
 * - High (`priority === "high"`): Lucide `ArrowUp` on a soft warning squircle.
 * - Normal (`priority === "normal"`): Lucide `Minus` in quiet ink (unboxed in compact rows).
 * - Low (`priority === "low"` or `urgency === "low"` / `"fyi"`): Lucide `ArrowDown` in quiet ink (unboxed in compact rows).
 * - Info (`isInfo === true`): omitted from the compact priority slot (Info appears in the state slot instead).
 *
 * Colours use semantic tokens (`--tone-danger`, `--tone-warning`, `--muted-foreground`) and never act as the sole cue:
 * every level has its own distinct Lucide shape and accessible label.
 */

import { ArrowDown, ArrowUp, Info, Minus, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";

export type InboxPriorityLevel = "urgent" | "high" | "normal" | "low" | "info";
export type InboxPriorityIconName = "triangle-alert" | "arrow-up" | "minus" | "arrow-down" | "info";

export interface InboxPrioritySpec {
  level: InboxPriorityLevel;
  icon: InboxPriorityIconName;
  label: string;
  ariaLabel: string;
  /** Whether the compact row slot wraps the icon in a soft tinted 22x22 squircle. */
  boxed: boolean;
  /** Whether the compact row slot renders a marker (Info entries leave the priority slot empty). */
  showInCompactSlot: boolean;
}

const SPECS: Record<InboxPriorityLevel, InboxPrioritySpec> = {
  urgent: {
    level: "urgent",
    icon: "triangle-alert",
    label: "Urgent",
    ariaLabel: "Urgent priority",
    boxed: true,
    showInCompactSlot: true,
  },
  high: {
    level: "high",
    icon: "arrow-up",
    label: "High",
    ariaLabel: "High priority",
    boxed: true,
    showInCompactSlot: true,
  },
  normal: {
    level: "normal",
    icon: "minus",
    label: "Normal",
    ariaLabel: "Normal priority",
    boxed: false,
    showInCompactSlot: true,
  },
  low: {
    level: "low",
    icon: "arrow-down",
    label: "Low",
    ariaLabel: "Low priority",
    boxed: false,
    showInCompactSlot: true,
  },
  info: {
    level: "info",
    icon: "info",
    label: "Info",
    ariaLabel: "Info entry",
    boxed: false,
    showInCompactSlot: false,
  },
};

export function resolveInboxPriorityLevel(input: {
  urgency?: string | null;
  priority?: string | null;
  isInfo?: boolean;
}): InboxPriorityLevel {
  if (input.isInfo) return "info";
  const urgency = (input.urgency ?? "").trim().toLowerCase();
  if (urgency === "urgent" || urgency === "critical") return "urgent";
  const priority = (input.priority ?? "").trim().toLowerCase();
  if (priority === "urgent" || priority === "critical") return "urgent";
  if (priority === "high") return "high";
  if (priority === "low" || urgency === "low" || urgency === "fyi" || urgency === "quiet") return "low";
  return "normal";
}

export function resolveInboxPrioritySpec(input: {
  urgency?: string | null;
  priority?: string | null;
  isInfo?: boolean;
}): InboxPrioritySpec {
  return SPECS[resolveInboxPriorityLevel(input)];
}

function PriorityIcon({ icon, className, strokeWidth }: { icon: InboxPriorityIconName; className: string; strokeWidth: number }) {
  switch (icon) {
    case "triangle-alert":
      return <TriangleAlert className={className} strokeWidth={strokeWidth} aria-hidden="true" />;
    case "arrow-up":
      return <ArrowUp className={className} strokeWidth={strokeWidth} aria-hidden="true" />;
    case "arrow-down":
      return <ArrowDown className={className} strokeWidth={strokeWidth} aria-hidden="true" />;
    case "info":
      return <Info className={className} strokeWidth={strokeWidth} aria-hidden="true" />;
    case "minus":
    default:
      return <Minus className={className} strokeWidth={strokeWidth} aria-hidden="true" />;
  }
}

export interface InboxPriorityMarkerProps {
  urgency?: string | null;
  priority?: string | null;
  isInfo?: boolean;
  /** `"icon"` for compact list/bell rows (22x22 slot); `"chip"` for entry headers (24px labelled squircle). */
  variant?: "icon" | "chip";
  className?: string;
}

export function InboxPriorityMarker({
  urgency,
  priority,
  isInfo = false,
  variant = "icon",
  className,
}: InboxPriorityMarkerProps) {
  const spec = resolveInboxPrioritySpec({ urgency, priority, isInfo });

  if (variant === "icon") {
    if (!spec.showInCompactSlot) return null;
    const toneClass =
      spec.level === "urgent"
        ? "bg-[hsl(var(--tone-danger)/0.12)] text-[hsl(var(--tone-danger-fg))] dark:bg-[hsl(var(--tone-danger)/0.16)]"
        : spec.level === "high"
          ? "bg-[hsl(var(--tone-warning)/0.12)] text-[hsl(var(--tone-warning-fg))] dark:bg-[hsl(var(--tone-warning)/0.16)]"
          : spec.level === "low"
            ? "text-muted-foreground/75"
            : "text-muted-foreground/55";

    return (
      <span
        data-inbox-priority={spec.level}
        title={spec.ariaLabel}
        aria-label={spec.ariaLabel}
        className={cn(
          "inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[7px]",
          toneClass,
          className,
        )}
      >
        <PriorityIcon icon={spec.icon} className="h-[13px] w-[13px]" strokeWidth={spec.boxed ? 2.1 : 2} />
      </span>
    );
  }

  const chipToneClass =
    spec.level === "urgent"
      ? "bg-[hsl(var(--tone-danger)/0.12)] text-[hsl(var(--tone-danger-fg))] dark:bg-[hsl(var(--tone-danger)/0.16)]"
      : spec.level === "high"
        ? "bg-[hsl(var(--tone-warning)/0.12)] text-[hsl(var(--tone-warning-fg))] dark:bg-[hsl(var(--tone-warning)/0.16)]"
        : "bg-muted text-muted-foreground";

  return (
    <span
      data-inbox-priority={spec.level}
      title={spec.ariaLabel}
      aria-label={spec.ariaLabel}
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1 rounded-[8px] px-2 text-xs font-medium",
        chipToneClass,
        className,
      )}
    >
      <PriorityIcon icon={spec.icon} className="h-3 w-3 shrink-0" strokeWidth={2.1} />
      <span>{spec.label}</span>
    </span>
  );
}
