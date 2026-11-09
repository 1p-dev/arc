import { forwardRef, memo, useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactElement } from "react";
import { AlertTriangle, ChevronDown, Cpu, Hourglass, Zap } from "lucide-react";
import { MODEL_PIN_CHIP_WORDS } from "@/lib/modelInitiatedBy";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ComposerActionTooltip, EXPANDING_CONTROL_TOOLTIP_DELAY_MS } from "@/components/chat/ComposerActionTooltip";
import { ModelInfoModal } from "@/components/ModelInfoModal";
import { useModelEffortState, type ModelEffortState } from "@/hooks/useModelEffortState";
import { useSurface } from "@/hooks/use-surface";
import { getSidebarChatControlsHandoff } from "@/lib/sidebar-navigation";
import type { ModelChoice } from "@/monitors/hooks";
import type { AccountKind } from "@/lib/accountKind";
import { cn } from "@/lib/utils";
import { ModelPickerPanel } from "./ModelPickerPanel";
import { NARROW_ROOM_HIDDEN, NARROW_ROOM_SR_ONLY, TOUCH_REACH, WARN_TEXT } from "./pickerStyles";

/**
 * The composer's one model-and-effort picker (private-repo/1p/plans/ui-shell/ B53, design A
 * of model-picker-mock.html): one trigger reading "GPT-6 Sol · High", one
 * panel with the model list and the effort control. It replaces the split
 * model chip and effort chip. On a phone and in the Sidekick panel the same
 * panel floats 8px in from the screen's edges, above the trigger with its nub
 * on it, the providers turned into a row of pills (the mock under 700px).
 *
 * What it shows comes from `useModelEffortState` (one derivation of the
 * chat's model and effort, kept live by the model-choice revision and the
 * chat's own settings sync); what it does goes through ChatModelContext,
 * unchanged: a live chat queues one turn-boundary settings change, a new chat
 * carries the picks in its first message's session overrides.
 *
 * `currentSessionTokens`: when known, models whose window cannot hold the
 * thread read "Compaction needed" and a click offers to compact instead.
 */
function ModelEffortPickerImpl({
  currentSessionTokens,
  onCompactRequest,
}: {
  currentSessionTokens?: number;
  onCompactRequest?: () => void;
}) {
  const state = useModelEffortState();
  const { mobile, sidekickPanel } = useSurface();
  const stacked = mobile || sidekickPanel;
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState<{ model: ModelChoice; accountKind: AccountKind | undefined } | null>(null);
  const [handoff] = useState(() => getSidebarChatControlsHandoff());
  const searchRef = useRef<HTMLInputElement>(null);
  const providersRef = useRef<HTMLDivElement>(null);
  const modelsRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  // A portalled panel left open across a tab-away (and the reconnect that
  // follows) could come back stuck; close it on hide or window blur so the
  // operator always returns to a clean state.
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onVisibility = () => {
      if (document.hidden) close();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", close);
    };
  }, [open]);

  if (!state) return null;

  const trigger = (
    <PickerTrigger
      state={state}
      handoffModelLabel={handoff.modelLabel}
      handoffEffortLabel={handoff.effortLabel}
    />
  );
  const tooltip = (children: ReactElement) => (
    <ComposerActionTooltip
      icon={<Cpu className="h-4 w-4" />}
      title="Model and effort"
      description={
        state.fallback
          ? `${state.fallback.selectedLabel} isn't answering: runs are on ${state.fallback.activeLabel}${state.fallback.reason ? ` (${state.fallback.reason})` : ""}.`
          : state.pendingApply
            ? "Your change applies from the next turn."
            : "Choose which model answers in this chat, and how much it thinks."
      }
      delayMs={EXPANDING_CONTROL_TOOLTIP_DELAY_MS}
      suppressed={open || !(state.ready || handoff.modelLabel != null)}
    >
      {children}
    </ComposerActionTooltip>
  );
  const panel = (
    <ModelPickerPanel
      layout={stacked ? "stacked" : "columns"}
      state={state}
      currentSessionTokens={currentSessionTokens}
      onCompactRequest={onCompactRequest}
      onClose={() => setOpen(false)}
      onMoreDetails={(model, accountKind) => setInfo({ model, accountKind })}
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
      onClose={() => setInfo(null)}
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
      <Popover open={open} onOpenChange={setOpen}>
        {tooltip(<PopoverTrigger asChild>{trigger}</PopoverTrigger>)}
        <PopoverContent
          ref={contentRef}
          side="top"
          align="start"
          arrow
          // The mock's placement: the panel starts 18px left of the trigger
          // and 5px above it, and the nub reaches about 4px onto it. Radix
          // adds the arrow's measured 8px (its 10px less the 1px it tucks
          // under the panel at each end) to the offset.
          alignOffset={-18}
          sideOffset={-3}
          collisionPadding={stacked ? 8 : 16}
          aria-label="Model and effort"
          // 640px with its 6px padding, as the mock's `.A` is; on a phone the
          // width of the screen less 8px each side. On the new-chat page the
          // composer sits mid-screen and the panel is taller than the room
          // above it: cap it at the space Radix measures, and let the lists
          // give up height first.
          className={cn(
            "flex max-h-[var(--radix-popover-content-available-height)] flex-col p-1.5",
            stacked ? "w-[calc(100vw-16px)] max-w-[640px]" : "w-[640px] max-w-[calc(100vw-32px)]",
          )}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            // A phone's keyboard would cover half the panel: open on the
            // panel itself, not in the search field.
            if (stacked) contentRef.current?.focus({ preventScroll: true });
            else searchRef.current?.focus();
          }}
          onEscapeKeyDown={keepOpenWhileSearchHasText}
        >
          {panel}
        </PopoverContent>
      </Popover>
      {infoModal}
    </>
  );
}

export const ModelEffortPicker = memo(ModelEffortPickerImpl);

/**
 * The one trigger (mock `.trigger`): the model name, a dot and the effort in
 * the muted tone, a fast glyph while fast mode is on, the amber state while
 * runs land on a fallback, an hourglass while a change waits for the next
 * turn. The name and effort spans carry the attributes the sidebar handoff
 * reads, so a chat-to-chat move holds the old labels until the new ones are
 * ready (lib/sidebar-navigation.ts). When the composer leaves it under 200px
 * of room, every portrait phone, it shows the model alone (B63; the room is
 * TRIGGER_ROOM in pickerStyles).
 */
const PickerTrigger = forwardRef<
  HTMLButtonElement,
  {
    state: ModelEffortState;
    handoffModelLabel: string | null;
    handoffEffortLabel: string | null;
  } & ButtonHTMLAttributes<HTMLButtonElement>
>(function PickerTrigger({ state, handoffModelLabel, handoffEffortLabel, className, ...rest }, ref) {
  const ready = state.ready;
  const visible = ready || handoffModelLabel != null;
  // Operator ruling 2026-09-11: during a fallback the trigger names the model
  // that is SERVING, in the warn tone with the alert glyph; the panel's notice
  // and the tooltip say which model was selected.
  const modelText = state.fallback
    ? state.fallback.activeLabel
    : ready
      ? state.label
      : handoffModelLabel ?? state.label;
  const effortText = ready ? state.effortText : handoffEffortLabel ?? state.effortText;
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
        "relative inline-flex h-7 min-w-0 shrink items-center gap-1.5 rounded-[9px] pl-[9px] pr-2 text-xs font-medium tracking-[-0.154px] transition-colors",
        "hover:bg-accent aria-expanded:bg-accent dark:hover:bg-sidebar-primary dark:aria-expanded:bg-sidebar-primary",
        state.fallback ? WARN_TEXT : "text-foreground",
        !visible && "invisible",
        className,
      )}
    >
      <span aria-hidden className={cn(TOUCH_REACH, "inset-x-0 -inset-y-2")} />
      <span className="sr-only">Model and effort: </span>
      {state.fallback && <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />}
      {state.pendingApply && (
        <>
          <Hourglass className={cn("h-3.5 w-3.5 shrink-0", WARN_TEXT)} aria-hidden />
          <span className="sr-only">(applies from the next turn) </span>
        </>
      )}
      <span data-composer-model-label className="min-w-0 truncate">
        {modelText}
      </span>
      {state.fallback && <span className="sr-only"> (running on a fallback)</span>}
      {/* In a narrow room (B63) the dot goes and the word is hidden visually
          only: the name still reads "<model>, <effort>" and the handoff
          still finds the word. */}
      {effortText && (
        <>
          <span
            aria-hidden
            className={cn("h-[3px] w-[3px] shrink-0 rounded-full bg-muted-foreground [corner-shape:round]", NARROW_ROOM_HIDDEN)}
          />
          <span className="sr-only">, </span>
          <span data-composer-effort-label className={cn("shrink-0 font-normal text-muted-foreground", NARROW_ROOM_SR_ONLY)}>
            {effortText}
          </span>
        </>
      )}
      {state.pinnedBy && (
        <>
          <span
            aria-hidden
            className={cn("h-[3px] w-[3px] shrink-0 rounded-full bg-muted-foreground [corner-shape:round]", NARROW_ROOM_HIDDEN)}
          />
          <span className="sr-only">, </span>
          <span data-composer-model-actor className={cn("shrink-0 font-normal text-muted-foreground", NARROW_ROOM_SR_ONLY)}>
            {MODEL_PIN_CHIP_WORDS[state.pinnedBy]}
          </span>
        </>
      )}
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
