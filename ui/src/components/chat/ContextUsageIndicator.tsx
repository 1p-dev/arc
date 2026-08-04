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
 *   - Colour remains a generic fullness scale. Compaction status comes from
 *     the optional runner-resolved warning and trigger fields instead.
 *
 * The denominator is always the real provider-surface model window. Warning,
 * trigger, reserve and compactor headroom values are separate policy details
 * and never make the displayed model look smaller. Older gateways omit those
 * details, so the existing percentage descriptions remain the fallback.
 */

import { useCallback, useState } from "react";
import { useSingleModelLookup, splitModelRef, useSessionContextUsage } from "@/monitors/hooks";
import { useChatModelOptional } from "@/contexts/ChatModelContext";
// Plain Dialog, not AlertDialog: AlertDialog deliberately suppresses
// outside-click dismissal (its semantic is "you must consciously
// dismiss"). Frank wants this one to close on backdrop click like a
// regular modal -- Dialog does that natively + adds the small X close
// in the corner for free.
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import { getSidebarChatControlsHandoff } from "@/lib/sidebar-navigation";

const CONTEXT_GAUGE_TRIGGER_CLASS =
  "shrink-0 w-8 h-8 min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 rounded-full hover:bg-accent flex items-center justify-center transition-colors text-muted-foreground hover:text-foreground touch-manipulation focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2";

type ContextUsagePolicy = {
  warningBoundaryTokens?: number;
  compactionTriggerTokens?: number;
  suppression?: "openai_server";
};

function normalizePolicyBoundary(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

export function ContextUsageGaugeIcon({
  percentage,
  className,
}: {
  percentage?: number | null;
  className?: string;
}) {
  const pct = Math.min(100, Math.max(0, percentage ?? 0));
  const radius = 7;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (pct / 100) * circumference;
  const strokeClass =
    pct >= 80
      ? "stroke-[hsl(var(--destructive))]"
      : pct >= 50
        ? "stroke-[hsl(var(--status-warn))]"
        : "stroke-muted-foreground";

  return (
    <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true" className={className}>
      <circle cx="8" cy="8" r={radius} fill="none" strokeWidth="2.25" className="stroke-border" />
      <circle
        cx="8"
        cy="8"
        r={radius}
        fill="none"
        strokeWidth="2.75"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
        transform="rotate(-90 8 8)"
        className={`${strokeClass} transition-[stroke-dashoffset] duration-200 ease-out motion-reduce:transition-none`}
      />
    </svg>
  );
}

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

const fullTokenFormatter = new Intl.NumberFormat("en-GB", {
  maximumFractionDigits: 0,
});

function CompactConversationDialog({
  open,
  onOpenChange,
  onCompactRequest,
  usage,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCompactRequest: () => void;
  usage?: {
    effective: number;
    contextWindow: number;
    pct: number;
    pctRounded: number;
    barClass: string;
  };
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Compact this thread now?</DialogTitle>
          <DialogDescription className="space-y-2">
            <span className="block">
              Compacting is useful: it summarises the older parts of this conversation and frees up
              room in the model's context window so the chat can keep going without slowing down or
              hitting the limit.
            </span>
            <span className="block">
              But it isn't free. The summary <em>is</em> the new memory of everything before this
              point. Fine detail in older messages may be paraphrased or dropped, and the assistant
              cannot re-read the originals afterwards.
            </span>
            <span className="block">
              Automatic compaction is active on this thread -- it will trigger on its own as the
              context fills up. Manually compacting now is only worthwhile if you want a clean break
              or you're about to switch to a smaller model.
            </span>
            {usage ? (
              <span className="block pt-1">
                <span className="flex items-center justify-between text-xs tabular-nums text-muted-foreground mb-1">
                  <span>
                    {formatTokens(usage.effective)} / {formatTokens(usage.contextWindow)}
                  </span>
                  <span>{usage.pctRounded}%</span>
                </span>
                <span className="block h-1.5 w-full rounded-full bg-muted overflow-hidden">
                  <span
                    className={`block h-full rounded-full transition-all ${usage.barClass}`}
                    style={{ width: `${usage.pct}%` }}
                  />
                </span>
              </span>
            ) : null}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="sm:flex-row sm:justify-between">
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              onOpenChange(false);
              onCompactRequest();
            }}
            className="bg-muted text-muted-foreground hover:bg-muted/80"
          >
            Compact now
          </Button>
          <Button type="button" autoFocus onClick={() => onOpenChange(false)}>
            Not now
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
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
type SessionUsageRow = {
  lastTurnPromptTokens?: number;
  inputTokens?: number;
};

function pickEffectiveTokens(
  row: SessionUsageRow | undefined,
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
  sessionKey,
  onCompactRequest,
  confirmOpen: controlledOpen,
  onConfirmOpenChange,
}: {
  sessionRow: SessionUsageRow | undefined;
  /**
   * The active session's key. When provided, the gauge reads the AUTHORITATIVE
   * server-computed prompt size (`session_index.context_usage` ->
   * getSessionContextUsage). The denominator comes from the composer's settled
   * active model so a model switch takes effect before the next turn completes;
   * the session's recorded window is the fallback. Without a session key the
   * gauge falls back to the legacy row + active-model derivation.
   */
  sessionKey?: string;
  /**
   * When provided, the gauge is clickable: clicking opens a confirm
   * dialog ("Compacting is useful, but ...") and on confirm calls this
   * callback. The caller is responsible for actually firing `/compact`.
   * When omitted the gauge is purely informational (still has tooltip).
   */
  onCompactRequest?: () => void;
  /**
   * Optional controlled mode for the confirm dialog. When provided, an
   * external trigger (e.g. the model picker's "Compaction Needed" row) can
   * open the same dialog by setting `confirmOpen=true`. Uncontrolled when
   * omitted -- internal state drives open/close from the gauge button alone.
   */
  confirmOpen?: boolean;
  onConfirmOpenChange?: (open: boolean) => void;
}) {
  const [internalConfirmOpen, setInternalConfirmOpen] = useState(false);
  const [handoffContextPercentage] = useState(
    () => getSidebarChatControlsHandoff().contextPercentage,
  );
  const confirmOpen = controlledOpen ?? internalConfirmOpen;
  const setConfirmOpen = useCallback(
    (next: boolean) => {
      onConfirmOpenChange?.(next);
      if (controlledOpen === undefined) {
        setInternalConfirmOpen(next);
      }
    },
    [controlledOpen, onConfirmOpenChange],
  );
  // Pulled from local hooks rather than props so the composer call site
  // stays clean. Both providers are already mounted in every chat tree;
  // optional `useChatModelOptional` returns null when the indicator is
  // rendered outside one and we render nothing.
  // Authoritative per-session usage (single source of truth). Populated once
  // the `session_index.context_usage` RPC resolves; null before that.
  const usage = useSessionContextUsage(sessionKey);
  // The RPC additions are optional so this component remains compatible while
  // an older gateway or a freshly restarted runtime returns the legacy shape.
  const usageWithPolicy = usage as (NonNullable<typeof usage> & ContextUsagePolicy) | null;

  // The selected model owns the denominator, including between selection and
  // the first completed turn on that model. Wait for its lightweight catalogue
  // lookup to settle so the previous model's window never paints during a switch.
  const chatModel = useChatModelOptional();
  const activeModelId = chatModel?.activeModel ?? chatModel?.effectiveModel ?? null;
  const [activeProvider, activeModelKey] = splitModelRef(activeModelId);
  const activeModelLookup = useSingleModelLookup(activeProvider, activeModelKey);
  const activeModel = activeModelLookup.model;
  const activeModelReady =
    chatModel == null || (chatModel.modelReady && (!activeModelId || activeModelLookup.settled));

  let contextWindow: number | undefined;
  let effective: number | undefined;
  if (sessionKey) {
    // The server owns the numerator. The settled composer model owns the window;
    // the server value describes the last completed turn and can still belong to
    // the previous model while a newly selected model is starting.
    // `effective <= 0` means the server couldn't trust any figure (e.g. it
    // rejected an over-window/stale last-turn value -> source "none"); hide the
    // gauge rather than show a misleading 0%. It self-heals on the next turn.
    if (activeModelReady && usage && usage.effective > 0) {
      contextWindow = activeModel?.contextWindow ?? usage.contextWindow ?? undefined;
      effective = usage.effective;
    }
  } else {
    // Legacy fallback. Don't render when we have neither a window nor a row.
    contextWindow = activeModel?.contextWindow;
    const picked = pickEffectiveTokens(sessionRow, contextWindow);
    if (sessionRow && contextWindow && contextWindow > 0) {
      effective = picked?.tokens ?? sessionRow.lastTurnPromptTokens ?? sessionRow.inputTokens ?? 0;
    }
  }
  // The controlled dialog must remain available even before usage settles:
  // the mobile overflow and model picker both open it from external triggers.
  // The gauge itself still stays hidden until it has honest usage numbers.
  if (!contextWindow || contextWindow <= 0 || !effective || effective <= 0) {
    const usageStillLoading = sessionKey != null && (usage == null || !activeModelReady);
    return (
      <>
        {usageStillLoading && handoffContextPercentage != null ? (
          <div
            data-composer-context-handoff
            data-composer-context-indicator
            data-context-percentage={handoffContextPercentage}
            aria-hidden
            className={`${CONTEXT_GAUGE_TRIGGER_CLASS} pointer-events-none`}
          >
            <ContextUsageGaugeIcon percentage={handoffContextPercentage} />
          </div>
        ) : null}
        {onCompactRequest && confirmOpen ? (
          <CompactConversationDialog
            open={confirmOpen}
            onOpenChange={setConfirmOpen}
            onCompactRequest={onCompactRequest}
          />
        ) : null}
      </>
    );
  }
  // Clamp % at 100% so an over-window value just pins the ring full.
  const pct = Math.min(100, Math.max(0, (effective / contextWindow) * 100));
  const modelName = activeModel?.name ?? activeModelKey ?? usage?.model ?? null;
  const pctRounded = pct < 1 ? Math.max(1, Math.round(pct * 10) / 10) : Math.round(pct);

  // A model switch changes the denominator immediately, while the recorded
  // policy describes the model that completed the previous turn. Apply the
  // policy only when both identities and the real window still agree.
  const recordedProvider = usageWithPolicy?.providerOverride ?? usageWithPolicy?.modelProvider;
  const recordedModel = usageWithPolicy?.modelOverride ?? usageWithPolicy?.model;
  const policyMatchesActiveModel =
    !activeModelId ||
    ((!activeProvider || !recordedProvider || activeProvider === recordedProvider) &&
      (!activeModelKey || !recordedModel || activeModelKey === recordedModel));
  const policyMatchesWindow =
    usageWithPolicy?.contextWindow == null || usageWithPolicy.contextWindow === contextWindow;
  const useResolvedPolicy = policyMatchesActiveModel && policyMatchesWindow;
  const warningBoundaryTokens = useResolvedPolicy // secret-scan-ok -- token count
    ? normalizePolicyBoundary(usageWithPolicy?.warningBoundaryTokens)
    : undefined;
  const compactionTriggerTokens = useResolvedPolicy // secret-scan-ok -- token count
    ? normalizePolicyBoundary(usageWithPolicy?.compactionTriggerTokens)
    : undefined;
  const suppression = useResolvedPolicy ? usageWithPolicy?.suppression : undefined;
  const tokensUntilCompaction =
    compactionTriggerTokens === undefined
      ? undefined
      : Math.max(0, compactionTriggerTokens - effective);

  const barClass =
    pct >= 80
      ? "bg-destructive"
      : pct >= 50
        ? "bg-[hsl(var(--status-warn))]"
        : "bg-muted-foreground";

  const contextStatus =
    suppression === "openai_server"
      ? "OpenAI manages automatic compaction for this thread."
      : compactionTriggerTokens !== undefined && effective >= compactionTriggerTokens
        ? "At or past the compaction trigger."
        : warningBoundaryTokens !== undefined && effective >= warningBoundaryTokens
          ? tokensUntilCompaction !== undefined
            ? `About ${formatTokens(tokensUntilCompaction)} tokens remain before compaction.`
            : "Close to the compaction point."
          : warningBoundaryTokens !== undefined || compactionTriggerTokens !== undefined
            ? "Below the compaction warning point."
            : pct >= 80
              ? "Context is nearly full."
              : pct >= 50
                ? "Context is filling up."
                : "Plenty of room remains.";

  const tooltipDetails = (
    <div className="space-y-2.5">
      <section aria-label="Usage">
        <h3 className="text-[10px] font-semibold uppercase tracking-wide text-popover-foreground/70">
          Usage
        </h3>
        <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 tabular-nums">
          <dt>Used</dt>
          <dd className="text-right font-medium text-popover-foreground">
            {formatTokens(effective)} / {formatTokens(contextWindow)} ({pctRounded}%)
          </dd>
          {modelName ? (
            <>
              <dt>Model</dt>
              <dd className="truncate text-right font-medium text-popover-foreground">
                {modelName}
              </dd>
            </>
          ) : null}
          {suppression === "openai_server" ? (
            <>
              <dt>Compaction</dt>
              <dd className="text-right font-medium text-popover-foreground">Managed by OpenAI</dd>
            </>
          ) : (
            <>
              {warningBoundaryTokens !== undefined ? (
                <>
                  <dt>Warning point</dt>
                  <dd className="text-right font-medium text-popover-foreground">
                    {formatTokens(warningBoundaryTokens)}
                  </dd>
                </>
              ) : null}
              {compactionTriggerTokens !== undefined ? (
                <>
                  <dt>Compaction trigger</dt>
                  <dd className="text-right font-medium text-popover-foreground">
                    {formatTokens(compactionTriggerTokens)}
                  </dd>
                </>
              ) : null}
            </>
          )}
        </dl>
      </section>

      <section aria-label="Status" className="border-t border-border/70 pt-2">
        <h3 className="text-[10px] font-semibold uppercase tracking-wide text-popover-foreground/70">
          Status
        </h3>
        <p className="mt-0.5">{contextStatus}</p>
      </section>

      {onCompactRequest ? (
        <p className="border-t border-border/70 pt-2">
          Click to open a confirmation. Nothing is compacted until you choose Compact now.
        </p>
      ) : null}
    </div>
  );

  const gauge = <ContextUsageGaugeIcon percentage={pct} />;
  const accessibleUsage = `Context usage ${pctRounded}% of ${fullTokenFormatter.format(contextWindow)}-token window. ${contextStatus}`;

  if (!onCompactRequest) {
    return (
      <ComposerActionTooltip
        icon={gauge}
        title="Context usage"
        description={tooltipDetails}
        panelClassName="w-72"
        descriptionBelowHeader
      >
        <div
          role="img"
          data-composer-context-indicator
          data-context-percentage={pct}
          aria-label={accessibleUsage}
          className={`${CONTEXT_GAUGE_TRIGGER_CLASS} cursor-default`}
        >
          {gauge}
        </div>
      </ComposerActionTooltip>
    );
  }

  return (
    <>
      <ComposerActionTooltip
        icon={gauge}
        title="Context usage"
        description={tooltipDetails}
        panelClassName="w-72"
        descriptionBelowHeader
      >
        <button
          type="button"
          data-composer-context-indicator
          data-context-percentage={pct}
          onClick={() => setConfirmOpen(true)}
          aria-label={`${accessibleUsage} Click to open compaction confirmation; nothing changes until you confirm.`}
          className={`${CONTEXT_GAUGE_TRIGGER_CLASS} cursor-pointer`}
        >
          {gauge}
        </button>
      </ComposerActionTooltip>
      <CompactConversationDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        onCompactRequest={onCompactRequest}
        usage={{ effective, contextWindow, pct, pctRounded, barClass }}
      />
    </>
  );
}
