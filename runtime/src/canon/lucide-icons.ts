/**
 * Full Lucide icon name list and choice icon/colour validators.
 *
 * The icon name list (`lucide-icons.json`) is generated from the installed
 * `lucide-react` package and pinned to it by `lucide-icons.test.ts`.
 * `RESERVED_ICONS` and `TONES` remain single-owned in `a2ui-chat-catalogue.mjs`.
 */

import { RESERVED_ICONS, TONES } from "./a2ui-chat-catalogue.mjs";
import LUCIDE_ICONS_JSON from "./lucide-icons.json" with { type: "json" };

export type ChoiceColour = (typeof TONES)[number];

export const LUCIDE_ICONS_VERSION: string = LUCIDE_ICONS_JSON.version;
export const LUCIDE_ICON_NAMES: readonly string[] = Object.freeze(LUCIDE_ICONS_JSON.icons);
export const LUCIDE_ICON_SET: ReadonlySet<string> = new Set(LUCIDE_ICON_NAMES);
export const RESERVED_CHROME_ICON_SET: ReadonlySet<string> = new Set(RESERVED_ICONS);

const TONE_SET: ReadonlySet<string> = new Set(TONES);

export const CHOICE_COLOUR_ALIASES: Readonly<Record<string, ChoiceColour>> = Object.freeze({
  red: "danger",
  green: "success",
  primary: "brand",
  amber: "warning",
  orange: "warning",
  blue: "info",
});

/** True when `name` is a known Lucide kebab-case icon name (regardless of reservation). */
export function isLucideIconName(name: string): boolean {
  return LUCIDE_ICON_SET.has(name);
}

/** True when `name` is one of Arc's reserved chrome icons (lock, key, shield, payment). */
export function isReservedChromeIcon(name: string): boolean {
  return RESERVED_CHROME_ICON_SET.has(name);
}

/** True when `name` is a valid Lucide icon name and not reserved for Arc chrome. */
export function isAllowedChoiceIcon(name: string): boolean {
  return LUCIDE_ICON_SET.has(name) && !RESERVED_CHROME_ICON_SET.has(name);
}

/**
 * Validate an optional choice `icon`. Never refuses: unknown or reserved icons
 * are dropped and reported in `warning` so the caller can inform the agent.
 */
export function normaliseChoiceIcon(raw: unknown): { icon?: string; warning?: string } {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (typeof raw !== "string") {
    return { warning: "icon must be a Lucide icon name string, so it was left off." };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }
  const normalized = trimmed.toLowerCase();
  if (RESERVED_CHROME_ICON_SET.has(normalized)) {
    return { warning: `icon '${trimmed}' is reserved for Arc chrome, so it was left off.` };
  }
  if (!LUCIDE_ICON_SET.has(normalized)) {
    return { warning: `icon '${trimmed}' isn't in the set, so it was left off.` };
  }
  return { icon: normalized };
}

/**
 * Validate an optional choice `colour`. Accepts `TONES` (`neutral`, `brand`,
 * `success`, `warning`, `danger`, `info`) plus aliases (`red`->danger,
 * `green`->success, `primary`->brand, `amber`/`orange`->warning, `blue`->info).
 * Never refuses: anything else coerces to `neutral` with a `warning`.
 */
export function normaliseChoiceColour(raw: unknown): { colour?: ChoiceColour; warning?: string } {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (typeof raw !== "string") {
    return {
      colour: "neutral",
      warning: "colour must be a supported tone, so 'neutral' was used.",
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }
  const normalized = trimmed.toLowerCase();
  if (TONE_SET.has(normalized)) {
    return { colour: normalized as ChoiceColour };
  }
  const alias = CHOICE_COLOUR_ALIASES[normalized];
  if (alias) {
    return { colour: alias };
  }
  return {
    colour: "neutral",
    warning: `colour '${trimmed}' isn't in the set, so 'neutral' was used.`,
  };
}
