/**
 * Small circular gauge showing how much of the active model's context window
 * the current thread is filling. Sits to the left of the Mic button in the
 * composer footer, same physical size. Tooltip on hover reveals the exact
 * numbers + a hint about compaction.
 *
 * Data source:
 *   - `lastTurnPromptTokens` (session_index column populated by the
 *     llm_output + after_compaction hooks) -- this is the actual outgoing
 *     prompt size, the right thing to compare to the model window.
 *   - Falls back to `inputTokens` (cumulative-across-turns) capped at the
 *     model window when lastTurn is missing/stale, so the gauge still shows
 *     something sensible on sessions written by older plugin builds.
 *
 * Behaviour:
 *   - Hidden when there's no usable data (no token count or no model window).
 *   - Stroke fills clockwise from 12 o'clock.
 *   - Colour ramps from muted to warn to destructive as the % grows, so the
 *     operator notices when the thread is approaching the compaction
 *     threshold (~80%) without having to read the number.
 */

import { useMemo } from "react";
import type { ModelChoice, SessionRow } from "@/monitors/hooks";
import { useConnectedModels } from "@/monitors/hooks";
import { useChatModelOptional } from "@/contexts/ChatModelContext";

/** Format n as "23k", "1.2M", or "0". */
function formatTokens(n: number | undefined): string {
  if (!n || n <= 0) return "0";
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(Math.round(n));
}

/**
 * Choose the most-honest "current prompt size" we can. Prefers
 * lastTurnPromptTokens (the actual last-turn outgoing prompt), but tolerates
 * the stale-value case where the plugin shipped before the after_compaction
 * hook landed: if the stored value is more than the model window can possibly
 * hold, it's stale -- fall back to capping cumulative inputTokens at the
 * window. Returns null when we have nothing usable.
 */
function pickEffectiveTokens(row: SessionRow | undefined, contextWindow: number | undefined): number | null {
  if (!row) return null;
  const lastTurn = row.lastTurnPromptTokens;
  const cumulative = row.inputTokens;
  if (lastTurn && lastTurn > 0) {
    // Sanity guard: lastTurn cannot legitimately exceed the model's window.
    // If it does the row was written by an older plugin build (or pre-
    // compaction) and is stale -- fall through to the cumulative path.
    if (!contextWindow || lastTurn <= contextWindow * 1.05) return lastTurn;
  }
  if (cumulative && cumulative > 0) {
    return contextWindow ? Math.min(cumulative, contextWindow) : cumulative;
  }
  return null;
}

export function ContextUsageIndicator({
  sessionRow,
}: {
  sessionRow: SessionRow | undefined;
}) {
  // Pulled from local hooks rather than props so the composer call site
  // stays clean. Both providers are already mounted in every chat tree;
  // optional `useChatModelOptional` returns null when the indicator is
  // rendered outside one and we render nothing.
  const chatModel = useChatModelOptional();
  const { models } = useConnectedModels();
  const activeModelId = chatModel?.activeModel ?? chatModel?.effectiveModel ?? null;

  const activeModel = useMemo(() => {
    if (!activeModelId) return null;
    return (
      models.find(
        (m: ModelChoice) =>
          `${m.provider}/${m.id}` === activeModelId || m.id === activeModelId,
      ) ?? null
    );
  }, [activeModelId, models]);

  const contextWindow = activeModel?.contextWindow;
  const effective = pickEffectiveTokens(sessionRow, contextWindow);

  // Nothing to show.
  if (effective == null || !contextWindow || contextWindow <= 0) return null;

  const pct = Math.min(100, Math.max(0, (effective / contextWindow) * 100));
  const pctRounded = pct < 1 ? Math.max(1, Math.round(pct * 10) / 10) : Math.round(pct);

  // SVG circle math: r=7, circumference = 2πr ≈ 43.98. The stroke is
  // dasharray=C and dashoffset shrinks to fill. Rotate -90° so the stroke
  // starts at 12 o'clock and grows clockwise.
  const R = 7;
  const C = 2 * Math.PI * R;
  const dashOffset = C - (pct / 100) * C;

  // Colour bands. Tailwind tokens that already exist in the theme.
  // - <50%: muted (unobtrusive)
  // - 50-79%: status-warn (heads up)
  // - 80%+: status-destructive (compaction imminent / very close to limit)
  const strokeClass =
    pct >= 80
      ? "stroke-[hsl(var(--destructive))]"
      : pct >= 50
        ? "stroke-[hsl(var(--status-warn))]"
        : "stroke-muted-foreground";

  // Tooltip text: native title attribute keeps this dependency-free. Lines
  // separated by literal newlines render fine in browser tooltips.
  const title = [
    `Context: ${formatTokens(effective)} / ${formatTokens(contextWindow)} (${pctRounded}%)`,
    activeModel?.name ? `Model: ${activeModel.name}` : null,
    pct >= 80
      ? "Close to the compaction point. The next turn may auto-compact the thread."
      : pct >= 50
        ? "Filling up. Compaction will trigger near 80%."
        : "Plenty of room.",
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <div
      role="img"
      aria-label={`Context usage ${pctRounded}% of window`}
      title={title}
      className="shrink-0 w-8 h-8 min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 rounded-full hover:bg-accent flex items-center justify-center transition-colors text-muted-foreground hover:text-foreground cursor-default"
    >
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        {/* Track: subtle ring */}
        <circle
          cx="8"
          cy="8"
          r={R}
          fill="none"
          strokeWidth="1.5"
          className="stroke-border"
        />
        {/* Progress: rotates so it starts at 12 o'clock and grows clockwise */}
        <circle
          cx="8"
          cy="8"
          r={R}
          fill="none"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeDasharray={C}
          strokeDashoffset={dashOffset}
          transform="rotate(-90 8 8)"
          className={strokeClass}
          style={{ transition: "stroke-dashoffset 250ms ease-out" }}
        />
      </svg>
    </div>
  );
}
