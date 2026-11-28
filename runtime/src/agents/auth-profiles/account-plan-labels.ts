/**
 * Generic plan-label string normalization shared by provider account-identity
 * collectors via `player-one/plugin-sdk/provider-sign-in`.
 *
 * Pure string work, no I/O and no store access. Provider-specific branding
 * lives in each provider's own extension (`extensions/anthropic/account-identity.ts`,
 * `extensions/openai/codex-account-identity.ts`).
 */

export function titleCase(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

/**
 * Clean an unrecognised plan code into something presentable rather than
 * dropping it -- e.g. "claude_max_5x" -> "Max 5x", "team_v2" -> "Team V2".
 * Strips provider/noise words and title-cases the rest (keeping "5x"/"20x"
 * multipliers lowercase). Returns undefined if nothing meaningful remains.
 */
export function cleanupPlanLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const cleaned = raw
    .replace(/[_-]+/g, " ")
    .replace(/\b(default|tier|claude|chatgpt|openai|ai|plan|subscription|account|type)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return undefined;
  }
  return cleaned
    .split(" ")
    .map((w) => (/^\d+\s*x$/i.test(w) ? w.toLowerCase().replace(/\s+/g, "") : titleCase(w)))
    .join(" ");
}
