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

import { useMemo, useState } from "react";
import type { ModelChoice, SessionRow } from "@/monitors/hooks";
import { useConnectedModels } from "@/monitors/hooks";
import { useChatModelOptional } from "@/contexts/ChatModelContext";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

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
 * lastTurnPromptTokens (the actual last-turn outgoing prompt). Falls back
 * to cumulative inputTokens only when both are within the model window --
 * otherwise the row is from a session that hasn't seen the new
 * after_compaction hook yet, both figures are stale post-compaction, and
 * we should return null (= "unknown") instead of pinning the gauge to
 * 100% and the picker to "Too small everywhere".
 */
function pickEffectiveTokens(
  row: SessionRow | undefined,
  contextWindow: number | undefined,
): { tokens: number; source: "last-turn" | "cumulative-capped" | "cumulative" } | null {
  if (!row) return null;
  const lastTurn = row.lastTurnPromptTokens;
  const cumulative = row.inputTokens;
  // Happy path: last-turn is present and physically fits the window.
  if (lastTurn && lastTurn > 0) {
    if (!contextWindow || lastTurn <= contextWindow) {
      return { tokens: lastTurn, source: "last-turn" };
    }
  }
  // Fallback: cumulative also fits the window (rare -- usually means a
  // short session). When cumulative exceeds the window the row is post-
  // compaction stale; we return null below.
  if (cumulative && cumulative > 0) {
    if (!contextWindow) return { tokens: cumulative, source: "cumulative" };
    if (cumulative <= contextWindow) return { tokens: cumulative, source: "cumulative-capped" };
  }
  // Both candidates are missing or impossibly large for this window. The
  // honest answer is "we don't know". The gauge renders nothing; the
  // picker treats this as "unknown" (no model gets disabled).
  return null;
}

export function ContextUsageIndicator({
  sessionRow,
  onCompactRequest,
}: {
  sessionRow: SessionRow | undefined;
  /**
   * When provided, the gauge is clickable: clicking opens a confirm
   * dialog ("Compacting is useful, but ...") and on confirm calls this
   * callback. The caller is responsible for actually firing `/compact`.
   * When omitted the gauge is purely informational (still has tooltip).
   */
  onCompactRequest?: () => void;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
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
  const picked = pickEffectiveTokens(sessionRow, contextWindow);

  // Don't render at all when we have no model window AND no session row:
  // nothing we could put on screen would be honest. Otherwise render the
  // gauge with whatever we have, clamping % at 100% so a stale-row value
  // that exceeds the window just shows a full ring rather than a sentinel
  // state. The picker handles the stale case separately by treating
  // out-of-bounds values as "unknown" (no model disabled) -- that lives in
  // the composer's currentSessionTokens computation, not here.
  if (!sessionRow || !contextWindow || contextWindow <= 0) return null;

  // Effective = best honest number we have. Prefer last-turn, fall back to
  // cumulative. If both exceed the window the gauge will show 100% (clamped)
  // -- that's a true visual signal even though the underlying number is
  // stale, because the user will compact and the column will refresh.
  const effective =
    picked?.tokens ??
    sessionRow.lastTurnPromptTokens ??
    sessionRow.inputTokens ??
    0;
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
  const barClass =
    pct >= 80
      ? "bg-destructive"
      : pct >= 50
        ? "bg-[hsl(var(--status-warn))]"
        : "bg-muted-foreground";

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

  const gauge = (
    <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
      {/* Track: subtle ring */}
      <circle
        cx="8"
        cy="8"
        r={R}
        fill="none"
        strokeWidth="2.25"
        className="stroke-border"
      />
      {/* Progress: rotates so it starts at 12 o'clock and grows clockwise */}
      <circle
        cx="8"
        cy="8"
        r={R}
        fill="none"
        strokeWidth="2.75"
        strokeLinecap="round"
        strokeDasharray={C}
        strokeDashoffset={dashOffset}
        transform="rotate(-90 8 8)"
        className={strokeClass}
        style={{ transition: "stroke-dashoffset 250ms ease-out" }}
      />
    </svg>
  );

  const sharedClass =
    "shrink-0 w-8 h-8 min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 rounded-full hover:bg-accent flex items-center justify-center transition-colors text-muted-foreground hover:text-foreground";

  if (!onCompactRequest) {
    return (
      <div
        role="img"
        aria-label={`Context usage ${pctRounded}% of window`}
        title={title}
        className={`${sharedClass} cursor-default`}
      >
        {gauge}
      </div>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setConfirmOpen(true)}
        aria-label={`Context usage ${pctRounded}% of window. Click to compact this thread now.`}
        title={`${title}\n\nClick to compact this thread now.`}
        className={`${sharedClass} cursor-pointer`}
      >
        {gauge}
      </button>
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        {/*
          AlertDialog deliberately ignores outside clicks by default
          (the "you must consciously dismiss" semantic that distinguishes
          AlertDialog from plain Dialog). Frank wants this one to behave
          like a regular dialog: click anywhere on the backdrop and it
          dismisses without doing anything. onPointerDownOutside still
          fires under the alert-dialog primitive; we just close manually
          via state. onEscapeKeyDown stays default (Esc also dismisses).
        */}
        <AlertDialogContent
          onPointerDownOutside={() => setConfirmOpen(false)}
          onInteractOutside={() => setConfirmOpen(false)}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Compact this thread now?</AlertDialogTitle>
            <AlertDialogDescription className="space-y-2">
              <span className="block">
                Compacting is useful: it summarises the older parts of this
                conversation and frees up room in the model's context window so
                the chat can keep going without slowing down or hitting the
                limit.
              </span>
              <span className="block">
                But it isn't free. The summary <em>is</em> the new memory of
                everything before this point. Fine detail in older messages may
                be paraphrased or dropped, and the assistant cannot re-read the
                originals afterwards.
              </span>
              <span className="block">
                Automatic compaction is active on this thread -- it will
                trigger on its own as the context fills up. Manually
                compacting now is only worthwhile if you want a clean break
                or you're about to switch to a smaller model.
              </span>
              {/* Visual usage bar -- no prose. Width clamped to 100%; if the
                  underlying value exceeds the window the bar pins full and
                  the colour goes destructive. */}
              <span className="block pt-1">
                <span className="flex items-center justify-between text-xs tabular-nums text-muted-foreground mb-1">
                  <span>
                    {formatTokens(effective)} / {formatTokens(contextWindow)}
                  </span>
                  <span>{pctRounded}%</span>
                </span>
                <span className="block h-1.5 w-full rounded-full bg-muted overflow-hidden">
                  <span
                    className={`block h-full rounded-full transition-all ${barClass}`}
                    style={{ width: `${pct}%` }}
                  />
                </span>
              </span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {/*
            Inverted layout:
              - LEFT: "Compact now" -- the destructive-ish action -- in a
                muted grey so it doesn't draw the eye. Automatic compaction
                handles this for you; doing it now is the heavier choice.
              - RIGHT: "Not now" -- the safer default -- in primary blue,
                which Radix reads as the preferred action and (helpfully)
                gives it the default focus.
            sm:flex-row-reverse is the trick: shadcn's AlertDialogFooter
            renders Cancel/Action in shadcn order; reversing on >= sm puts
            Action on the left visually while keeping a11y/focus order sane.
          */}
          {/*
            sm:flex-row-reverse puts AlertDialogAction (the "Compact now"
            button, second in DOM order) on the visual LEFT and AlertDialog
            Cancel ("Not now") on the visual RIGHT, matching Frank's call.
            sm:justify-between pushes them to opposite edges of the footer
            instead of clustering them; sm:!space-x-0 kills shadcn's
            default `space-x-2` which would otherwise add a redundant gap
            on the wrong side under row-reverse.
          */}
          <AlertDialogFooter className="sm:flex-row-reverse sm:justify-between sm:!space-x-0">
            <AlertDialogCancel className="bg-primary text-primary-foreground hover:bg-primary/90 mt-0">
              Not now
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmOpen(false);
                onCompactRequest();
              }}
              className="bg-muted text-muted-foreground hover:bg-muted/80 border border-border"
            >
              Compact now
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
