import { forwardRef, memo, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ComponentProps, type ReactElement } from "react";
import { AlertTriangle, ChevronDown, Cpu, Hourglass, Zap } from "lucide-react";
import { chosenByChipWords, chosenBySentence } from "@/lib/modelChosenByWords";
import { gonePinWords } from "@/lib/chatModelNotices";
import { formatAvailabilityUntil } from "@/lib/modelAvailability";
import { SELECT_MODEL_EVENT } from "@/lib/selectModelEvent";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { ComposerActionTooltip, EXPANDING_CONTROL_TOOLTIP_DELAY_MS } from "@/components/chat/ComposerActionTooltip";
import { ModelInfoModal } from "@/components/ModelInfoModal";
import { useModelEffortState, type ModelEffortState } from "@/hooks/useModelEffortState";
import { useSurface } from "@/hooks/use-surface";
import { getSidebarChatControlsHandoff } from "@/lib/sidebar-navigation";
import type { ModelChoice } from "@/monitors/hooks";
import type { AccountKind } from "@/lib/accountKind";
import { acpHarnessDisplayName } from "@/lib/acp-harness";
import type { HarnessChatModels } from "@/lib/harness-chat-models";
import { cn } from "@/lib/utils";
import { ModelPickerPanel } from "./ModelPickerPanel";
import { runOnHarnessDisplayName } from "./useEligibleHarnesses";
import { NARROW_ROOM_HIDDEN, NARROW_ROOM_SR_ONLY, STACKED_BILLING, TOUCH_REACH, WARN_TEXT } from "./pickerStyles";

/**
 * The composer's one model-and-effort picker (private-repo/1p/plans/ui-shell/ B53, design A
 * of model-picker-mock.html): one trigger reading "GPT-6 Sol · High" that
 * opens a big modal with the model list, the effort control and a sticky
 * bottom bar. Choosing a row only highlights it; the bar's Use applies it
 * (operator, 2026-11-13: "a modal (big) and a sticky bottom part that allows
 * Use"). The same modal is a full-height sheet on a phone and in the
 * Sidekick panel, the providers turned into a row of pills.
 *
 * What it shows comes from `useModelEffortState` (one derivation of the
 * chat's model and effort, kept live by the model-choice revision and the
 * chat's own settings sync); what it does goes through ChatModelContext,
 * unchanged: a live chat queues one turn-boundary settings change, a new chat
 * carries the picks in its first message's session overrides.
 *
 * `currentSessionTokens`: when known, models whose window cannot hold the
 * thread read "Compaction needed" and a click offers to compact instead.
 *
 * `harness`: a chat with a coding harness (lib/harness-chat-models.ts). The
 * picker offers the models it may use and marks the one its session runs,
 * with the effort levels the chosen model takes there (none where its harness
 * takes no effort) and no routing or Auto choice; `onOpen` re-reads the list
 * as it opens. A new chat that runs in another place (Run on) is offered an
 * ordinary chat's models, and gets the harness's back with its usual place.
 */
function ModelEffortPickerImpl({
  currentSessionTokens,
  onCompactRequest,
  harness: usualHarness,
  onOpen,
  disableRunOn = false,
  runOnLabel: runOnLabelOverride,
  harnessChatKey,
  onNewChat,
}: {
  currentSessionTokens?: number;
  onCompactRequest?: () => void;
  harness?: HarnessChatModels | null;
  onOpen?: () => void;
  /** True when the chat cannot use start-time Run on (remote agent, hosted chat, or read-only). */
  disableRunOn?: boolean;
  /** Names the harness of a started chat that runs elsewhere than its agent usually does; a new chat's comes from its pick. */
  runOnLabel?: string | null;
  /** The key of a chat known to run on a harness, for the panel's line on where a started chat runs. */
  harnessChatKey?: string | null;
  /** Starts a new chat with this chat's agent. */
  onNewChat?: () => void;
}) {
  const state = useModelEffortState(usualHarness);
  const harness = state?.place === "usual" ? usualHarness : null;
  const harnessName = harness ? acpHarnessDisplayName(harness.harness) : null;
  const runOnLabel =
    runOnLabelOverride !== undefined
      ? runOnLabelOverride
      : !disableRunOn && state?.isNewChat && state.runOn
        ? runOnHarnessDisplayName(state.runOn)
        : null;
  const { mobile, sidekickPanel } = useSurface();
  const stacked = mobile || sidekickPanel;
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState<{
    model: ModelChoice;
    accountKind: AccountKind | undefined;
    offInArc?: boolean;
  } | null>(null);
  const [handoff] = useState(() => getSidebarChatControlsHandoff());
  const searchRef = useRef<HTMLInputElement>(null);
  const providersRef = useRef<HTMLDivElement>(null);
  const modelsRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  // A send the composer refused for want of a model opens the picker straight
  // to the choice (the chat reads "Select a model").
  useEffect(() => {
    const openPicker = () => setOpen(true);
    window.addEventListener(SELECT_MODEL_EVENT, openPicker);
    return () => window.removeEventListener(SELECT_MODEL_EVENT, openPicker);
  }, []);

  if (!state) return null;

  const trigger = (
    <PickerTrigger
      state={state}
      handoffModelLabel={handoff.modelLabel}
      handoffEffortLabel={handoff.effortLabel}
      runOnLabel={runOnLabel}
    />
  );
  const tooltip = (children: ReactElement) => (
    <ComposerActionTooltip
      icon={<Cpu className="h-4 w-4" />}
      title={harnessName && !harness?.efforts ? "Model" : "Model and effort"}
      description={
        harnessName
          ? state.pendingApply
            ? "Your change applies from the next turn."
            : harness?.efforts
              ? `Choose which model ${harnessName} runs this chat on, and its effort.`
              : `Choose which model ${harnessName} runs this chat on.`
          : state.modelUnnamed
          ? "The model is chosen when the chat starts."
          : state.fallback
          ? `${state.fallback.selectedLabel} isn't answering: runs are on ${state.fallback.activeLabel}${state.fallback.reason ? ` (${state.fallback.reason})` : ""}.`
          : state.temporaryFallback?.active
            ? state.temporaryFallback.pinGone
              ? gonePinWords(state.temporaryFallback).tooltip
              : `Pinned to ${state.temporaryFallback.pinnedLabel}; this turn ran on ${state.temporaryFallback.fallbackLabel}${state.temporaryFallback.reason ? ` (${state.temporaryFallback.reason})` : ""}${typeof state.temporaryFallback.retryAt === "number" ? ` until ${formatAvailabilityUntil(state.temporaryFallback.retryAt)}` : ""}. Your pin stays active.`
          : state.modelRefusal
            ? state.modelRefusal.message
          : state.pendingApply
            ? "Your change applies from the next turn."
            : state.routeDecision && !state.needsSelection && !state.autoModel && (state.activeModel === null || state.routeDecision.source === "session_pin")
              ? `${state.label} (${state.routeDecision.label}). Choose which model answers in this chat, and how much it thinks.`
            : state.chosenBy && !state.needsSelection
              ? `${chosenBySentence(state.chosenBy, state.label)} Choose which model answers in this chat, and how much it thinks.`
              : "Choose which model answers in this chat, and how much it thinks."
      }
      delayMs={EXPANDING_CONTROL_TOOLTIP_DELAY_MS}
      suppressed={open || !(state.ready || handoff.modelLabel != null)}
    >
      {children}
    </ComposerActionTooltip>
  );
  const panel = (
    <StagedPlacePanel
      layout={stacked ? "stacked" : "columns"}
      harness={usualHarness ?? undefined}
      currentSessionTokens={currentSessionTokens}
      onCompactRequest={onCompactRequest}
      onClose={() => setOpen(false)}
      onMoreDetails={(model, accountKind, options) => setInfo({ model, accountKind, offInArc: options?.offInArc })}
      disableRunOn={disableRunOn}
      harnessChatKey={harnessChatKey}
      onNewChat={onNewChat}
      searchRef={searchRef}
      providersRef={providersRef}
      modelsRef={modelsRef}
    />
  );
  const infoModal = info ? (
    <ModelInfoModal
      model={info.model}
      subscription={info.accountKind === "subscription"}
      accountKind={info.accountKind}
      offInArc={info.offInArc}
      onClose={() => setInfo(null)}
      // Inside the dialog, not on the body: Radix keeps the pointer and the
      // focus within an open modal, so a card portalled to the body would be
      // out of reach.
      container={contentRef.current}
    />
  ) : null;

  // Escape in a search field that holds a query clears the query first (the
  // field's own handler) and closes on the next press. Radix hears Escape on
  // the document before the field does, so it is held here.
  const keepOpenWhileSearchHasText = (e: KeyboardEvent) => {
    const input = searchRef.current;
    if (input && input.value && document.activeElement === input) e.preventDefault();
  };

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (next) onOpen?.();
          setOpen(next);
        }}
      >
        {tooltip(<DialogTrigger asChild>{trigger}</DialogTrigger>)}
        <DialogContent
          ref={contentRef}
          showCloseButton={false}
          // Full screen on a phone: the dialog keeps the clock's room and the home indicator's, the strip under the
          // sticky bar in the bar's own tone.
          safeArea={stacked ? "screen" : undefined}
          footClassName="bg-popover"
          aria-label="Choose a model"
          // A big modal: a sheet that fills the screen on a phone and in the
          // Sidekick panel, and on a desktop a window of up to 980 by 800px
          // that never touches the screen's edge. The panel inside owns the
          // title, the search, the lists and the sticky bar.
          className={cn(
            "flex flex-col gap-0 overflow-hidden p-0",
            stacked
              ? [
                  "left-0 top-0 h-[100dvh] max-h-[100dvh] w-full max-w-none translate-x-0 translate-y-0 rounded-none border-0",
                  // Slide up from the bottom, not in from the centre's offsets.
                  "data-[state=open]:!slide-in-from-left-0 data-[state=open]:!slide-in-from-top-0 data-[state=open]:!slide-in-from-bottom-8 data-[state=open]:!zoom-in-100",
                  "data-[state=closed]:!slide-out-to-left-0 data-[state=closed]:!slide-out-to-top-0 data-[state=closed]:!slide-out-to-bottom-8 data-[state=closed]:!zoom-out-100",
                ]
              : "h-[min(800px,calc(100dvh-48px))] w-[min(980px,calc(100vw-48px))] max-w-none rounded-[24px]",
          )}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            // A phone's keyboard would cover half the sheet: open on the
            // sheet itself, not in the search field.
            if (stacked) contentRef.current?.focus({ preventScroll: true });
            else searchRef.current?.focus();
          }}
          onEscapeKeyDown={keepOpenWhileSearchHasText}
        >
          {panel}
          {infoModal}
        </DialogContent>
      </Dialog>
    </>
  );
}

export const ModelEffortPicker = memo(ModelEffortPickerImpl);

/** The panel, with the chat's model and effort read for the place highlighted under Run on, applied or not. */
function StagedPlacePanel(props: Omit<ComponentProps<typeof ModelPickerPanel>, "state" | "onStageRunOn">) {
  const [stagedRunOn, setStagedRunOn] = useState<string>();
  const state = useModelEffortState(props.harness, stagedRunOn);
  return state ? <ModelPickerPanel {...props} state={state} onStageRunOn={setStagedRunOn} /> : null;
}

/**
 * The one trigger (mock `.trigger`): the model name, a dot and the effort in
 * the muted tone, a fast glyph while fast mode is on, the amber state while
 * runs land on a fallback, an hourglass while a change waits for the next
 * turn, and after the effort what chose the model ("Rule: Coding", "Your
 * pick", "On your plan"). The name and effort spans carry the attributes the sidebar handoff
 * reads, so a chat-to-chat move holds the old labels until the new ones are
 * ready (lib/sidebar-navigation.ts). When the composer leaves it under 200px
 * of room, every portrait phone, it shows the model alone (B63; the room is
 * TRIGGER_ROOM in pickerStyles).
 */
/** Minimum visible text width (px) a trailing segment needs before we drop it and its bullet instead of showing "• …". */
const MIN_TRAILING_PART_PX = 40;

/**
 * When the composer leaves too little room for a trailing segment (effort, routing reason, billing) to show at least a
 * few letters before the ellipsis, hide that segment and its bullet visually (`sr-only` keeps the accessible name) so
 * the trigger never ends in a stray "• …".
 *
 * When a start-time Run on harness is picked, the harness name sits outside the truncating run (`shrink-0
 * whitespace-nowrap`) so it stays whole on a phone: trailing segments (effort, decision, billing) drop first, and if
 * the model name itself still overflows beside the harness name, the model name drops visually too so the harness name
 * is never cut to e.g. "Claude C…".
 */
function clipTrailingModelParts(el: HTMLElement): void {
  const lead = el.querySelector<HTMLElement>("[data-composer-model-lead]");
  const runOnPart = el.querySelector<HTMLElement>("[data-composer-run-on-part]");
  const parts = Array.from(el.querySelectorAll<HTMLElement>("[data-composer-model-part]"));
  for (const part of parts) part.removeAttribute("data-part-clipped");
  lead?.removeAttribute("data-part-clipped");
  runOnPart?.removeAttribute("data-lead-clipped");
  if (el.clientWidth <= 0) return;

  const overflows = () =>
    el.scrollWidth > el.clientWidth + 1 ||
    (lead !== null &&
      lead.dataset.partClipped !== "true" &&
      lead.scrollWidth > Math.max(0, lead.clientWidth) + 1);

  if (!overflows()) return;

  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (!overflows()) break;
    const part = parts[i];
    if (runOnPart) {
      // With a picked harness present, always drop effort / decision / billing before touching the harness name.
      part.dataset.partClipped = "true";
      continue;
    }
    const text = part.querySelector<HTMLElement>("[data-composer-part-text]");
    if (!text) continue;
    const rect = text.getBoundingClientRect();
    // Skip parts already hidden visually by the <200px container query (sr-only is 1px wide).
    if (rect.width <= 1) continue;
    // Billing words on a line of their own (narrow room) show whole or not at all, never by the few-letters rule.
    if (getComputedStyle(part).display === "block") {
      if (rect.width > el.clientWidth + 1) part.dataset.partClipped = "true";
      continue;
    }
    const clipRight = el.getBoundingClientRect().right;
    if (clipRight - rect.left < MIN_TRAILING_PART_PX) {
      part.dataset.partClipped = "true";
    } else {
      break;
    }
  }

  // If a picked harness is shown and the model name still overflows or cannot fit whole beside it,
  // hide the leading model run visually (sr-only) and drop the separator bullet so the harness stays whole.
  if (runOnPart && lead && overflows()) {
    lead.dataset.partClipped = "true";
    runOnPart.dataset.leadClipped = "true";
  }
}

const PickerTrigger = forwardRef<
  HTMLButtonElement,
  {
    state: ModelEffortState;
    handoffModelLabel: string | null;
    handoffEffortLabel: string | null;
    runOnLabel?: string | null;
  } & ButtonHTMLAttributes<HTMLButtonElement>
>(function PickerTrigger({ state, handoffModelLabel, handoffEffortLabel, runOnLabel, className, ...rest }, ref) {
  const textRef = useRef<HTMLSpanElement | null>(null);
  const ready = state.ready;
  const visible = ready || handoffModelLabel != null;
  // Operator ruling 2026-09-11: during a fallback the trigger names the model
  // that is SERVING, in the warn tone with the alert glyph; the panel's notice
  // and the tooltip say which model was selected.
  const temporaryFallback = state.temporaryFallback?.active ? state.temporaryFallback : null;
  const goneWords = temporaryFallback?.pinGone ? gonePinWords(temporaryFallback) : null;
  const goneAnswering = Boolean(goneWords && temporaryFallback?.fallbackLabel);
  const modelText = state.modelUnnamed
    ? "Its choice"
    : state.needsSelection
    ? "Select a model"
    : state.fallback
      ? state.fallback.activeLabel
      : goneWords
        ? goneWords.buttonModel
      : ready
        ? state.label
        : handoffModelLabel ?? state.label;
  // A started chat moved to another harness, before its first answer: nothing says which model runs it.
  const harnessAlone = Boolean(runOnLabel) && ready && !state.isNewChat && !state.effectiveModel;
  const billsLine = Boolean(state.servedBilling) && !state.needsSelection;
  const effortText = ready ? state.effortText : handoffEffortLabel ?? state.effortText;
  const decisionLabel =
    !state.modelUnnamed && !state.needsSelection && !state.fallback && !goneWords && !state.autoModel
      ? state.routeDecision &&
        state.routeDecision.source !== "auto" &&
        (state.activeModel === null || state.routeDecision.source === "session_pin")
        ? state.routeDecision.label
        : state.chosenBy
          ? chosenByChipWords(state.chosenBy)
          : null
      : null;

  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    const update = () => clipTrailingModelParts(el);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const trigger = el.closest<HTMLElement>("[data-composer-model-trigger]");
    const room = trigger?.closest<HTMLElement>("[data-composer-model-controls]") ?? trigger?.parentElement ?? null;
    if (!room) return;
    // Observe the outer flex-1 room and non-model siblings (pool chip, gauge), never the model trigger itself,
    // so clipping a trailing part cannot shrink the observed box and re-trigger measurement.
    const observer = new ResizeObserver(update);
    observer.observe(room);
    for (const child of Array.from(room.children)) {
      if (!trigger || !child.contains(trigger)) observer.observe(child);
    }
    return () => observer.disconnect();
  }, [
    modelText,
    effortText,
    runOnLabel,
    decisionLabel,
    temporaryFallback?.fallbackLabel,
    state.servedBilling,
    state.fast,
    state.fallback,
    state.pendingApply,
    visible,
  ]);

  return (
    <button
      ref={ref}
      type="button"
      {...rest}
      aria-busy={!ready}
      aria-label={visible ? undefined : "Loading model"}
      data-composer-model-trigger
      className={cn(
        // The mock's 28px trigger on every surface, its letter spacing
        // inherited from the 14px body; a finger gets the touch reach below.
        "relative inline-flex h-7 max-w-full min-w-0 shrink items-center gap-1.5 rounded-[9px] pl-[9px] pr-2 text-xs font-medium tracking-[-0.154px] transition-colors",
        "hover:bg-accent aria-expanded:bg-accent",
        state.fallback || state.needsSelection || Boolean(goneWords) ? WARN_TEXT : "text-foreground",
        !visible && "invisible",
        className,
      )}
    >
      <span aria-hidden className={cn(TOUCH_REACH, "inset-x-0 -inset-y-2")} />
      <span className="sr-only">Model and effort: </span>
      {(state.fallback || goneAnswering) && <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />}
      {state.pendingApply && (
        <>
          <Hourglass className={cn("h-3.5 w-3.5 shrink-0", WARN_TEXT)} aria-hidden />
          <span className="sr-only">(applies from the next turn) </span>
        </>
      )}
      {/* One truncating inline run so model, effort and routing reason clip with an ellipsis inside the trigger
          instead of overflowing onto sibling composer controls at narrow widths. When a start-time Run on harness
          is picked, it sits outside the truncating run (`shrink-0 whitespace-nowrap`) so the harness name stays
          whole on a phone while effort and model yield first. */}
      <span
        ref={textRef}
        data-composer-model-text
        className={cn(
          "min-w-0",
          runOnLabel ? "inline-flex items-center" : "truncate",
          billsLine && STACKED_BILLING.run,
        )}
      >
        {(() => {
          const leadingContent = (
            <>
              <span data-composer-model-label>
                {modelText}
              </span>
              {state.fallback && <span className="sr-only"> (running on a fallback)</span>}
              {/* In a narrow room (B63) the dot goes and the word is hidden visually
                  only: the name still reads "<model>, <effort>" and the handoff
                  still finds the word. */}
              {effortText && (
                <span data-composer-model-part="effort" className="data-[part-clipped=true]:sr-only">
                  <span
                    aria-hidden
                    className={cn("mx-1.5 inline-block h-[3px] w-[3px] rounded-full bg-muted-foreground align-middle [corner-shape:round]", NARROW_ROOM_HIDDEN)}
                  />
                  <span className="sr-only">, </span>
                  <span
                    data-composer-effort-label
                    data-composer-part-text
                    className={cn("font-normal text-muted-foreground", NARROW_ROOM_SR_ONLY)}
                  >
                    {effortText}
                  </span>
                </span>
              )}
              {/* What chose the model (routeDecision.label or lib/modelChosenByWords.ts),
                  hidden while Auto or a legacy fallback serves. */}
              {decisionLabel && (
                <span data-composer-model-part="decision" className="data-[part-clipped=true]:sr-only">
                  <span
                    aria-hidden
                    className={cn("mx-1.5 inline-block h-[3px] w-[3px] rounded-full bg-muted-foreground align-middle [corner-shape:round]", NARROW_ROOM_HIDDEN)}
                  />
                  <span className="sr-only">, </span>
                  <span
                    data-composer-model-actor
                    data-composer-part-text
                    className={cn("font-normal text-muted-foreground", NARROW_ROOM_SR_ONLY)}
                  >
                    {decisionLabel}
                  </span>
                </span>
              )}
              {/* Per-turn temporary fallback: indicates the temporary fallback model
                  without erasing the session's pinned model label above. */}
              {temporaryFallback && !goneWords && !state.fallback && (
                <span data-composer-model-part="fallback" className="data-[part-clipped=true]:sr-only">
                  <span
                    aria-hidden
                    className={cn("mx-1.5 inline-block h-[3px] w-[3px] rounded-full bg-muted-foreground align-middle [corner-shape:round]", NARROW_ROOM_HIDDEN)}
                  />
                  <span className="sr-only">, </span>
                  <span
                    data-composer-temporary-fallback
                    data-composer-part-text
                    className={cn("inline-flex items-center gap-1 align-middle font-normal", WARN_TEXT)}
                  >
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    <span className={NARROW_ROOM_SR_ONLY}>Fallback: {temporaryFallback.fallbackLabel}</span>
                  </span>
                </span>
              )}
              {/* A model that bills for each use says so, fallback or not (T-01ba3cb8b672): no per-use turn is silent. */}
              {billsLine && (
                <span
                  data-composer-model-part="billing"
                  className={cn("data-[part-clipped=true]:sr-only", STACKED_BILLING.part)}
                >
                  <span
                    aria-hidden
                    className={cn("mx-1.5 inline-block h-[3px] w-[3px] rounded-full bg-muted-foreground align-middle [corner-shape:round]", STACKED_BILLING.dot)}
                  />
                  <span className="sr-only">, </span>
                  <span
                    data-composer-model-billing
                    data-composer-part-text
                    className={cn("font-normal", WARN_TEXT)}
                  >
                    {state.servedBilling}
                  </span>
                </span>
              )}
            </>
          );
          return runOnLabel ? (
            <>
              {harnessAlone ? null : (
                <span data-composer-model-lead className="min-w-0 truncate data-[part-clipped=true]:sr-only">
                  {leadingContent}
                </span>
              )}
              {/* Picked Run on harness, shown only once a harness is explicitly chosen (never on Auto).
                  Stays shrink-0 whitespace-nowrap so the harness name is never truncated on a phone. */}
              <span
                data-composer-run-on-part
                className="group/run-on inline-flex shrink-0 items-center whitespace-nowrap"
              >
                {harnessAlone ? null : (
                  <span
                    aria-hidden
                    className="mx-1.5 inline-block h-[3px] w-[3px] rounded-full bg-muted-foreground align-middle [corner-shape:round] group-data-[lead-clipped=true]/run-on:hidden"
                  />
                )}
                <span className="sr-only">{harnessAlone ? "running on " : ", running on "}</span>
                <span
                  data-composer-run-on-label
                  className="font-normal text-muted-foreground"
                >
                  {runOnLabel}
                </span>
              </span>
            </>
          ) : (
            leadingContent
          );
        })()}
      </span>
      {state.fast && (
        <>
          <Zap className={cn("h-4 w-4 shrink-0", WARN_TEXT)} aria-hidden />
          <span className="sr-only">, fast mode on</span>
        </>
      )}
      {/* Points down open or closed, as the mock's does; only the row
          expanders turn (B56). */}
      <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );
});
