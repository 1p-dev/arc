import {
  Container,
  FileCode2,
  Film,
  GitBranch,
  Globe,
  Package,
  ShieldCheck,
  ShieldHalf,
  SlidersHorizontal,
  SquareTerminal,
  Trash2,
  Zap,
  type LucideIcon,
} from "lucide-react";
import {
  describeProgram,
  permissionModeLabel,
  type PermissionMode,
  type PermissionModeChoice,
} from "@/lib/permissionModes";
import { cn } from "@/lib/utils";

/**
 * The permission modes, drawn: one icon and one colour per mode, and the
 * program icons of the approval question. Shared by the agent's Permissions
 * tab, the approval card and the notifications panel, so a mode looks the same
 * wherever it appears. The facts (labels, which icon, which token) live in
 * lib/permissionModes; this file only turns them into components and classes.
 */

export const PERMISSION_MODE_ICONS: Readonly<Record<PermissionModeChoice, LucideIcon>> = {
  conservative: ShieldCheck,
  "most-things": ShieldHalf,
  everything: Zap,
  custom: SlidersHorizontal,
};

/**
 * Each mode's colour, as the three places it may go: the icon, a 10% tint
 * behind a chip, and the Permissions tab's chosen tile, which wears the
 * plan's ring and tint (exec-approvals, section 03). Never on a label. The
 * chosen tile's tint is an opaque mix with the card, not an alpha fill, so its
 * label keeps an opaque paint (ui-surfaces), and its ring sits on the surface
 * tier's shadow, which the tile keeps. The colour stays on the choice because
 * it says how much the agent may do: Everything should look chosen at a
 * glance (operator, 2026-11-11). Written out in full because Tailwind only
 * generates classes it can read literally; a test pins every class to the
 * mode's token in lib/permissionModes. The ring is a ring utility beside
 * shadow-surface, never one arbitrary shadow: Tailwind reads the comma in
 * shadow-[a,b] as a colour and draws no box-shadow at all.
 */
export const PERMISSION_MODE_TONES: Readonly<
  Record<PermissionModeChoice, { icon: string; tint: string; selected: string }>
> = {
  conservative: {
    icon: "text-[hsl(var(--permission-conservative))]",
    tint: "bg-[hsl(var(--permission-conservative)/0.1)]",
    selected: "bg-[color-mix(in_srgb,hsl(var(--permission-conservative))_10%,hsl(var(--card)))] shadow-surface ring-[1.5px] ring-[hsl(var(--permission-conservative)/0.35)]",
  },
  "most-things": {
    icon: "text-[hsl(var(--permission-most-things))]",
    tint: "bg-[hsl(var(--permission-most-things)/0.1)]",
    selected: "bg-[color-mix(in_srgb,hsl(var(--permission-most-things))_10%,hsl(var(--card)))] shadow-surface ring-[1.5px] ring-[hsl(var(--permission-most-things)/0.35)]",
  },
  everything: {
    icon: "text-[hsl(var(--permission-everything))]",
    tint: "bg-[hsl(var(--permission-everything)/0.1)]",
    selected: "bg-[color-mix(in_srgb,hsl(var(--permission-everything))_10%,hsl(var(--card)))] shadow-surface ring-[1.5px] ring-[hsl(var(--permission-everything)/0.35)]",
  },
  custom: {
    icon: "text-[hsl(var(--permission-custom))]",
    tint: "bg-[hsl(var(--permission-custom)/0.1)]",
    selected: "bg-[color-mix(in_srgb,hsl(var(--permission-custom))_10%,hsl(var(--card)))] shadow-surface ring-[1.5px] ring-[hsl(var(--permission-custom)/0.35)]",
  },
};

/** The mode's icon in the mode's colour. Decorative: whatever sits beside it names the mode. */
export function PermissionModeIcon({ mode, className }: { mode: PermissionModeChoice; className?: string }) {
  const Icon = PERMISSION_MODE_ICONS[mode];
  return (
    <Icon
      aria-hidden="true"
      data-permission-mode-icon={mode}
      className={cn("h-4 w-4 shrink-0", PERMISSION_MODE_TONES[mode].icon, className)}
    />
  );
}

type PermissionModeBadgeProps = {
  mode: PermissionModeChoice;
  /** The preset a Custom mode came from, which its label names. */
  customFrom?: PermissionMode | null;
  /** `plain` is icon and label; `chip` adds the mode's tint behind them. */
  variant?: "plain" | "chip";
  className?: string;
};

/**
 * `[ShieldHalf] Most things`, or `[SlidersHorizontal] Custom (from Most things)`.
 * The label keeps the surrounding text colour in both themes; only the icon
 * (and, as a chip, the tint) carries the mode's colour.
 */
export function PermissionModeBadge({ mode, customFrom, variant = "plain", className }: PermissionModeBadgeProps) {
  return (
    <span
      data-permission-mode={mode}
      className={cn(
        "inline-flex min-w-0 items-center gap-1.5",
        variant === "chip" && cn("rounded-md px-1.5 py-0.5", PERMISSION_MODE_TONES[mode].tint),
        className,
      )}
    >
      <PermissionModeIcon mode={mode} className="h-3.5 w-3.5" />
      <span className="truncate">{permissionModeLabel(mode, customFrom)}</span>
    </span>
  );
}

export const PROGRAM_ICONS: Readonly<Record<string, LucideIcon>> = {
  FileCode2,
  GitBranch,
  Globe,
  Film,
  Container,
  Package,
  Trash2,
  SquareTerminal,
};

/** The program's icon by kind (`FileCode2` for python3), or a terminal. Neutral colour. */
export function ProgramIcon({ program, className }: { program: string; className?: string }) {
  const { icon } = describeProgram(program);
  const Icon = PROGRAM_ICONS[icon] ?? SquareTerminal;
  return <Icon aria-hidden="true" data-program-icon={icon} className={cn("h-4 w-4 shrink-0", className)} />;
}
