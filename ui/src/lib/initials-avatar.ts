/**
 * Page half of initials avatars: the twelve named pairs (today's six unchanged
 * and first), contrast check for custom colours, and display resolution.
 * Parsing and checks live in `runtime/src/canon/initials-avatar.ts` (zero
 * imports; `Dockerfile.ui` copies that one file).
 */
import {
  normalizeInitialsHex,
  parseInitialsAvatarValue,
} from "../../../runtime/src/canon/initials-avatar.js";

export * from "../../../runtime/src/canon/initials-avatar.js";

export const INITIALS_PALETTE = [
  { name: "indigo", label: "Indigo", className: "bg-indigo-100 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-200", fill: "#e0e7ff", ink: "#4338ca" },
  { name: "violet", label: "Violet", className: "bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-200", fill: "#ede9fe", ink: "#6d28d9" },
  { name: "sky", label: "Sky", className: "bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-200", fill: "#e0f2fe", ink: "#0369a1" },
  { name: "emerald", label: "Emerald", className: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-200", fill: "#d1fae5", ink: "#047857" },
  { name: "amber", label: "Amber", className: "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-200", fill: "#fef3c7", ink: "#b45309" },
  { name: "rose", label: "Rose", className: "bg-rose-100 text-rose-700 dark:bg-rose-950 dark:text-rose-200", fill: "#ffe4e6", ink: "#be123c" },
  { name: "blue", label: "Blue", className: "bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-200", fill: "#dbeafe", ink: "#1d4ed8" },
  { name: "teal", label: "Teal", className: "bg-teal-100 text-teal-700 dark:bg-teal-950 dark:text-teal-200", fill: "#ccfbf1", ink: "#0f766e" },
  { name: "lime", label: "Lime", className: "bg-lime-100 text-lime-800 dark:bg-lime-950 dark:text-lime-200", fill: "#ecfccb", ink: "#3f6212" },
  { name: "orange", label: "Orange", className: "bg-orange-100 text-orange-800 dark:bg-orange-950 dark:text-orange-200", fill: "#ffedd5", ink: "#9a3412" },
  { name: "fuchsia", label: "Fuchsia", className: "bg-fuchsia-100 text-fuchsia-700 dark:bg-fuchsia-950 dark:text-fuchsia-200", fill: "#fae8ff", ink: "#a21caf" },
  { name: "stone", label: "Stone", className: "bg-stone-200 text-stone-700 dark:bg-stone-800 dark:text-stone-200", fill: "#e7e5e4", ink: "#44403c" },
] as const;

export type InitialsColors = (typeof INITIALS_PALETTE)[number];
export const AUTO_INITIALS_PALETTE_COUNT = 6;

const PAIR_BY_NAME = new Map<string, InitialsColors>(INITIALS_PALETTE.map((pair) => [pair.name, pair]));

export function getInitialsPairByName(name: string): InitialsColors | null {
  return PAIR_BY_NAME.get(name) ?? null;
}

/** Seeded automatic tint: picks from today's first six pairs so existing tints never move. */
export function getInitialsColors(seed: string): InitialsColors {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return INITIALS_PALETTE[hash % AUTO_INITIALS_PALETTE_COUNT]!;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

export function initialsContrastRatio(bgHex: string, fgHex: string): number | null {
  const [bg, fg] = [normalizeInitialsHex(bgHex), normalizeInitialsHex(fgHex)];
  if (!bg || !fg) return null;
  const [a, b] = [luminance(bg), luminance(fg)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export interface ResolvedInitialsDisplay {
  text: string;
  className?: string;
  style?: { backgroundColor: string; color: string };
  fill: string;
  ink: string;
}

export function resolveInitialsDisplay(params: { value?: string | null; seed: string; fallbackText: string }): ResolvedInitialsDisplay {
  const parsed = parseInitialsAvatarValue(params.value);
  const text = parsed?.text ?? params.fallbackText;
  if (parsed?.color?.kind === "custom") {
    const { bg: fill, fg: ink } = parsed.color;
    return { text, style: { backgroundColor: fill, color: ink }, fill, ink };
  }
  const pair = (parsed?.color?.kind === "pair" ? getInitialsPairByName(parsed.color.name) : null) ?? getInitialsColors(params.seed);
  return { text, className: pair.className, fill: pair.fill, ink: pair.ink };
}
