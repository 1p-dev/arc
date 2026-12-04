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
 * and never make the displayed model look smaller. Older runtimes omit those
 * details, so the existing percentage descriptions remain the fallback.
 */

import { useCallback, useMemo, useState } from "react";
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
import { Lightbulb, MessageSquarePlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import { getSidebarChatControlsHandoff } from "@/lib/sidebar-navigation";

const CONTEXT_GAUGE_TRIGGER_CLASS =
  "shrink-0 w-8 h-8 min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 rounded-full hover:bg-accent flex items-center justify-center transition-colors text-muted-foreground hover:text-foreground touch-manipulation focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2";

type ContextUsagePolicy = {
  warningBoundaryTokens?: number;
  compactionTriggerTokens?: number;
  suppression?: "openai_server";
  /** The model the count was actually MEASURED on, which is not always the one
   *  the next turn will dispatch to. Additive: absent on an older runtime, in
   *  which case the legacy `model`/`modelProvider` stand in. */
  usageModel?: string | null;
  usageModelProvider?: string | null;
  /** True when the measured pair equals the effective dispatch model, false
   *  when they disagree, null when the entry carries no provenance. */
  measuredOnEffective?: boolean | null;
  contextWindowSource?: string | null;
};

/** Which tokenizer a provider counts with. Only used to decide whether a count
 *  taken on one model can be spoken about in terms of another -- it cannot,
 *  across families, because the same text tokenises to different numbers.
 *
 *  Deliberately partial and fail-open: an unrecognised provider yields null and
 *  null never triggers suppression. Refusing to show a figure requires knowing
 *  the families differ, not merely failing to prove they match. */
function tokenizerFamily(provider: string | null | undefined): string | null {
  if (!provider) return null;
  const p = provider.toLowerCase();
  if (p === "anthropic" || p.startsWith("claude")) return "anthropic";
  if (p === "openai" || p === "openai-codex" || p === "azure-openai") return "o200k";
  if (p === "google" || p === "gemini") return "gemini";
  return null;
}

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

/** Exported for tests: the gauge that renders it needs far more scaffolding
 *  than the dialog's own choices do. */
export function CompactConversationDialog({
  open,
  onOpenChange,
  onCompactRequest,
  onNewChat,
  usage,
  measuredOn,
  measuredTokens,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCompactRequest: () => void;
  /** Start a fresh chat with the same agent instead of compacting. */
  onNewChat?: () => void;
  usage?: {
    effective: number;
    contextWindow: number;
    pct: number;
    pctRounded: number;
    barClass: string;
  };
  /** Set only when the ratio is being withheld because the count was measured
   *  on a different model than the one that will serve. The count is still
   *  true, so it is still shown -- what is withheld is the fraction. */
  measuredOn?: string | null;
  measuredTokens?: number;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="pb-2">Compact this thread now?</DialogTitle>
          <DialogDescription className="space-y-2">
            <span className="block">
              Compacting is useful: it summarises the older parts of this conversation and frees up
              room in the model's context window so the chat can keep going without slowing down or
              hitting the limit.
            </span>
            <span className="block">
              But it isn't free. The summary <em>is</em> the working memory of everything before
              this point, so fine detail in older messages may be paraphrased or dropped.
            </span>
            <span className="block">
              Automatic compaction is active on this thread, so it will trigger on its own as the
              context fills up. Manually compacting now is only worthwhile if you want a clean break
              or you're about to switch to a smaller model.
            </span>
            {/* Reads as one more paragraph, just labelled: the three above
                explain what compaction costs, this is the thing to do about
                it. */}
            <span className="block pt-3">
              <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-foreground">
                <Lightbulb className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                Try this
              </span>
              <span className="mt-2 block">
                If this thread has taught you something worth keeping, ask the assistant to write
                it up as a skill first, then start a new chat. The lesson outlives the
                conversation, and the new chat begins with room to work.
              </span>
            </span>
            {usage ? (
              <span className="block pt-4">
                <span className="flex items-center justify-between text-xs tabular-nums text-muted-foreground mb-2">
                  <span>
                    {formatTokens(usage.effective)} / {formatTokens(usage.contextWindow)}
                  </span>
                  <span>{usage.pctRounded}%</span>
                </span>
                <span className="block h-3 w-full rounded-full bg-muted overflow-hidden">
                  <span
                    className={`block h-full rounded-full transition-all ${usage.barClass}`}
                    style={{ width: `${usage.pct}%` }}
                  />
                </span>
              </span>
            ) : null}
            {!usage && measuredOn ? (
              /* No bar: a percentage here would be a claim about how much room
                 the NEXT turn has, and this count was taken on another model
                 whose tokenizer counts differently. The number stays because it
                 is true; the fraction goes because it would not be. */
              <span className="block pt-1 text-xs text-muted-foreground">
                {measuredTokens != null ? `${formatTokens(measuredTokens)} used, ` : ""}
                measured on {measuredOn}. This chat is now set to a different model, so the
                percentage is not shown until it runs a turn.
              </span>
            ) : null}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="mt-2 border-t border-border pt-4 sm:flex-row sm:justify-between">
          {/* The two ways to get the clean break the text above describes, side
              by side. A new chat keeps this conversation exactly as it is and
              starts somewhere empty; compacting rewrites this one's memory in
              place. The operator is here because context is filling up, and
              starting fresh is often the better answer -- it was just not
              offered, so the only door out of this dialog was to compact or to
              do nothing. */}
          <div className="flex flex-col gap-2 sm:flex-row">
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
            {onNewChat ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  onOpenChange(false);
                  onNewChat();
                }}
              >
                <MessageSquarePlus className="h-4 w-4" aria-hidden="true" />
                New chat
              </Button>
            ) : null}
          </div>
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
  sessionExists = true,
  onCompactRequest,
  confirmOpen: controlledOpen,
  onConfirmOpenChange,
  onNewChat,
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
   * Whether the session has a saved `session_index` row. When false (unsaved
   * side chat or brand-new chat before its first turn), skips the
   * `session_index.context_usage` RPC until the row appears. Defaults to true.
   */
  sessionExists?: boolean;
  /**
   * Start a fresh chat with the same agent. Passed in rather than built here:
   * routing does not belong to a gauge, and building it here would have made
   * every render of this component require a Router.
   */
  onNewChat?: () => void;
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
  // Re-read per session, and only when the navigation asked for it.
  //
  // This used to be `useState(() => …)`: a mount-time snapshot with no setter.
  // The indicator is NOT remounted when the session changes, so that value
  // outlived the navigation that set it — `finishSidebarNavigation` deletes the
  // dataset attribute, but the captured number stayed — and every later
  // navigation painted the FIRST chat's gauge while the new session's usage was
  // still loading. Going to a new chat showed the previous chat's percentage,
  // which is what the operator reported.
  //
  // Keying on `sessionKey` scopes it to the navigation it belongs to, and
  // honouring `preserve` respects the flag the handoff already carried and this
  // component ignored. When neither holds, the gauge shows nothing until this
  // session's own payload arrives, rather than another session's number.
  const handoffContextPercentage = useMemo(() => {
    const handoff = getSidebarChatControlsHandoff();
    return handoff.preserve ? handoff.contextPercentage : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey]);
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
  // the `session_index.context_usage` RPC resolves; null before that. Skipped
  // while the chat has no saved `session_index` row yet.
  const usage = useSessionContextUsage(sessionKey, { enabled: sessionExists });
  // The RPC additions are optional so this component remains compatible while
  // an older runtime or a freshly restarted runtime returns the legacy shape.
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
      // The MEASURED model owns the denominator, because it owns the numerator.
      // This used to prefer `activeModel?.contextWindow` -- the composer's
      // selected model -- which produced the operator's "621k / 372k = 100%":
      // a count taken on one model (1M window) divided by the window of an
      // override model (372k). Two different models, one fraction.
      //
      // Worse than wrong: not convertible. Anthropic and o200k tokenise the
      // same text to different counts, so no correction factor rescues that
      // figure -- which is why the fix is the right denominator, not a scaled
      // one. The old ordering is kept as the fallback for entries the runtime
      // has no recorded window for.
      contextWindow = usage.contextWindow ?? activeModel?.contextWindow ?? undefined;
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
  // Which model the count was taken on, and whether that is the model the next
  // turn will actually go to. `measuredOnEffective` is the runtime's own answer;
  // when an older entry does not carry it, fall back to comparing the refs, and
  // when there is no provenance at all make no claim either way.
  const measuredProvider = usageWithPolicy?.usageModelProvider ?? null;
  const measuredModel = usageWithPolicy?.usageModel ?? null;
  const measuredOn =
    measuredModel && measuredProvider ? `${measuredProvider}/${measuredModel}` : measuredModel;
  const dispatchProvider = usageWithPolicy?.providerOverride ?? usageWithPolicy?.modelProvider ?? activeProvider;
  const dispatchModel = usageWithPolicy?.modelOverride ?? usageWithPolicy?.model ?? activeModelKey;
  const measurementDisagrees =
    usageWithPolicy?.measuredOnEffective === false ||
    (usageWithPolicy?.measuredOnEffective == null &&
      !!measuredModel &&
      !!dispatchModel &&
      (measuredModel !== dispatchModel || (!!measuredProvider && !!dispatchProvider && measuredProvider !== dispatchProvider)));

  // RULED (operator, via {971}/{90d}): when the measured model and the model
  // that will serve disagree, render NO RATIO -- not an annotated one. A
  // percentage is a claim about headroom for the NEXT turn, and a count taken
  // on another model, in another tokenizer family, cannot make that claim. The
  // count itself is still true and still shown; only the fraction goes.
  //
  // The asymmetry is deliberate: hiding a gauge for one turn costs a glance,
  // showing a stale "100%" cost the operator eight hours of believing a thread
  // was full when nothing had ever compacted.
  const suppressRatio = measurementDisagrees;

  // The controlled dialog must remain available even before usage settles:
  // the mobile overflow and model picker both open it from external triggers.
  // The gauge itself still stays hidden until it has honest usage numbers.
  if (suppressRatio || !contextWindow || contextWindow <= 0 || !effective || effective <= 0) {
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
            measuredOn={suppressRatio ? measuredOn : null}
            measuredTokens={suppressRatio ? effective : undefined}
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
        onNewChat={onNewChat}
        usage={{ effective, contextWindow, pct, pctRounded, barClass }}
      />
    </>
  );
}
