import type { ProviderUsageWindow } from "@/gateway/providerUsage";

const WEEK_WINDOW_RE = /(^|· )Week$/u;

/**
 * Pick the single usage bar for an account's row on Admin -> Accounts:
 * - Prefer an exact "Week" window when present (Claude, ChatGPT, Codex, Grok, Kimi).
 * - Otherwise (per-group windows such as Antigravity's "Gemini Models · Week" and
 *   "Claude and GPT models · Week"), exclude spent non-account-wide groups while
 *   another group still serves (`servingGroupsLift`), prefer weekly group windows
 *   when present, and return the most constrained serving group (highest fill %).
 * - When every group is spent/blocked, fall back to all windows so the row shows 100%.
 */
export function accountRowUsageWindow(
  windows: readonly ProviderUsageWindow[] | undefined,
): ProviderUsageWindow | undefined {
  if (!windows || windows.length === 0) return undefined;
  const exactWeek = windows.find((w) => w.label === "Week");
  if (exactWeek) return exactWeek;

  const serving = windows.filter(
    (w) => !(w.accountWide === false && (w.blocked === true || w.usedPercent >= 100)),
  );
  const activePool = serving.length > 0 ? serving : windows;
  const weeklyPool = activePool.filter((w) => WEEK_WINDOW_RE.test(w.label));
  const candidates = weeklyPool.length > 0 ? weeklyPool : activePool;

  let best = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    const next = candidates[i]!;
    const bestPct = best.blocked ? 100 : best.usedPercent;
    const nextPct = next.blocked ? 100 : next.usedPercent;
    if (nextPct > bestPct) {
      best = next;
    }
  }
  return best;
}
