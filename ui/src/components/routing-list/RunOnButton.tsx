import { Check, ChevronDown, Sparkles } from "lucide-react";
import { useRef, useState, type KeyboardEvent } from "react";
import { CHIP_BASE, CHIP_NEUTRAL, ROW_CURRENT, ROW_HOVER } from "@/components/chat/model-picker/pickerStyles";
import {
  refusedOverOwnSignIn,
  refusedWhilePoolSignInRests,
  useEligibleHarnesses,
  type EligibleHarnessWireRow,
} from "@/components/chat/model-picker/useEligibleHarnesses";
import { ResponsivePopover } from "@/components/ui/responsive-popover";
import {
  CHAIN_ENTRY_AUTO_HARNESS_TOKEN,
  CHAIN_ENTRY_NATIVE_HARNESS,
  type ChainEntryHarness,
} from "@/lib/chainEntry";
import { RUN_ON_OPTIONS, runOnOption, type RunOnOption } from "@/lib/chainEntryHarness";
import { localizeInstantsInText } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";
import { HarnessLogo } from "@/pages/admin/harnesses/HarnessVisualParts";

export interface RunOnEligibilityContext {
  agentId?: string;
  projectId?: string;
  poolId?: string;
}

export interface RunOnButtonProps {
  /** Human-readable model name for accessible labels. */
  modelName: string;
  /** Raw chain entry (e.g. `anthropic/claude-opus-4-6`) used to query `routing.eligibleHarnesses`. */
  entry?: string;
  /** Optional rule-fixed context (only sent when the rule itself fixes an agent, project, or pool). */
  context?: RunOnEligibilityContext;
  /** The entry's harness preference (`undefined` / `null` means Auto). */
  harness: ChainEntryHarness | null;
  /** Called with a canonical harness id, or `null` for Auto. */
  onChange: (harness: ChainEntryHarness | null) => void;
  disabled?: boolean;
  /**
   * Offer a coding harness only once the runtime has said it can run: while that is read, or when the read fails, only
   * Auto and Arc can be picked. An agent's own settings set this; a rule's menu, whose agent may be unknown, does not.
   */
  requireAnswer?: boolean;
}

function OptionMark({ option, className }: { option: RunOnOption; className?: string }) {
  if (option.logoId) {
    return <HarnessLogo id={option.logoId} name={option.label} className={cn("size-3.5", className)} />;
  }
  return <Sparkles className={cn("size-3.5 shrink-0 text-muted-foreground", className)} aria-hidden="true" />;
}

/**
 * A rule entry's optional "Run on" harness selector, sitting beside the
 * model's EffortButton in `ModelRoutingEditor` (default Auto). Opens a nubbed
 * popover on desktop and a bottom Drawer sheet on phones via
 * `ResponsivePopover`. Kept visually distinct from model Auto ("Choose where
 * to run") and never silently clears a saved harness.
 */
export function RunOnButton({
  modelName,
  entry,
  context,
  harness,
  onChange,
  disabled = false,
  requireAnswer = false,
}: RunOnButtonProps) {
  const [open, setOpen] = useState(false);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const current = runOnOption(harness ?? undefined);
  const currentId = harness ?? CHAIN_ENTRY_AUTO_HARNESS_TOKEN;
  const trimmedEntry = entry?.trim() || undefined;

  const eligibility = useEligibleHarnesses({
    enabled: open && Boolean(trimmedEntry),
    entry: trimmedEntry,
    agentId: context?.agentId,
    projectId: context?.projectId,
    poolId: context?.poolId,
    requirePool: false,
  });

  // An answer that is still being read, failed, or belongs to a previous entry greys nothing out by itself; with
  // `requireAnswer` it keeps every coding harness from being picked.
  const eligibilityActive =
    !eligibility.loading &&
    !eligibility.error &&
    eligibility.data !== null &&
    (!eligibility.data.entry || !trimmedEntry || eligibility.data.entry === trimmedEntry);
  const rowByHarness = new Map<string, EligibleHarnessWireRow>();
  if (eligibilityActive && eligibility.data) {
    for (const row of eligibility.data.harnesses) {
      rowByHarness.set(row.harness, row);
    }
  }

  const rowForOption = (option: RunOnOption): EligibleHarnessWireRow | undefined =>
    option.id === CHAIN_ENTRY_AUTO_HARNESS_TOKEN ? undefined : rowByHarness.get(option.id);
  // A rule outlives a coder's own sign-in that has expired or is at its limit now, so that stays on offer, with its
  // reason. So does an ordinary agent's app while its pool's sign-in is at its limit; its other pool refusals don't
  // pass by themselves, and grey it out.
  const isOptionRefused = (option: RunOnOption): boolean => {
    const row = rowForOption(option);
    if (row) return !row.eligible && !refusedOverOwnSignIn(row) && !refusedWhilePoolSignInRests(row);
    return requireAnswer && option.id !== CHAIN_ENTRY_AUTO_HARNESS_TOKEN && option.id !== CHAIN_ENTRY_NATIVE_HARNESS;
  };
  const answerStatus =
    requireAnswer && !eligibilityActive ? (eligibility.error ?? "Checking where this agent can run…") : null;

  const enabledIndices: number[] = [];
  for (let i = 0; i < RUN_ON_OPTIONS.length; i++) {
    if (!isOptionRefused(RUN_ON_OPTIONS[i])) enabledIndices.push(i);
  }
  const currentIndex = RUN_ON_OPTIONS.findIndex((option) => option.id === currentId);
  const activeTabIndex =
    currentIndex >= 0 && enabledIndices.includes(currentIndex)
      ? currentIndex
      : (enabledIndices[0] ?? 0);

  const pick = (option: RunOnOption) => {
    if (isOptionRefused(option)) return;
    onChange(option.id === CHAIN_ENTRY_AUTO_HARNESS_TOKEN ? null : option.id);
    setOpen(false);
  };

  const handleOptionKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (enabledIndices.length === 0) return;
    const pos = enabledIndices.indexOf(index);
    const currentPos = pos >= 0 ? pos : 0;
    let nextIndex: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = enabledIndices[(currentPos + 1) % enabledIndices.length];
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIndex = enabledIndices[(currentPos - 1 + enabledIndices.length) % enabledIndices.length];
    } else if (event.key === "Home") {
      nextIndex = enabledIndices[0];
    } else if (event.key === "End") {
      nextIndex = enabledIndices[enabledIndices.length - 1];
    }
    if (nextIndex === null) return;
    event.preventDefault();
    optionRefs.current[nextIndex]?.focus();
  };

  const trigger = (
    <button
      type="button"
      disabled={disabled}
      aria-label={`Run on ${current.badgeLabel} for ${modelName}`}
      aria-haspopup="dialog"
      data-run-on-button={currentId}
      className={cn(
        CHIP_BASE,
        CHIP_NEUTRAL,
        "h-8 gap-1 rounded-full [corner-shape:round] px-3 text-xs text-foreground transition-colors hover:bg-[hsl(var(--button-hover))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60 aria-expanded:bg-[hsl(var(--button-hover))] [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11",
      )}
    >
      <span className="text-muted-foreground">Run on</span>
      {current.logoId ? <HarnessLogo id={current.logoId} name={current.label} className="size-3.5" /> : null}
      <span className="font-semibold">{current.badgeLabel}</span>
      <ChevronDown className="size-3 text-muted-foreground" aria-hidden="true" />
    </button>
  );

  return (
    <ResponsivePopover
      open={open}
      onOpenChange={setOpen}
      trigger={trigger}
      title={`Choose where to run ${modelName}`}
      description="Optional harness preference for this model."
      popover={{
        arrow: true,
        align: "end",
        collisionPadding: 12,
        className:
          "flex max-h-[min(24rem,var(--radix-popover-content-available-height,calc(100dvh-24px)))] w-72 flex-col p-1.5",
      }}
      sheetClassName="px-4 pb-4"
    >
      {(surface) => (
        <div className="flex min-h-0 flex-1 flex-col">
          {surface === "popover" ? (
            <div className="shrink-0 px-2.5 pb-1.5 pt-1">
              <p className="text-xs font-semibold text-foreground">Choose where to run</p>
              <p className="text-xs text-muted-foreground">Optional harness preference for this model.</p>
            </div>
          ) : (
            <p className="shrink-0 px-2.5 pb-1.5 text-xs text-muted-foreground">
              Optional harness preference for this model.
            </p>
          )}
          {answerStatus ? (
            <p role="status" data-run-on-status className="shrink-0 px-2.5 pb-1.5 text-xs text-muted-foreground">
              {answerStatus}
            </p>
          ) : null}
          <div
            role="radiogroup"
            aria-label={`Choose where to run ${modelName}`}
            className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain py-0.5"
          >
            {RUN_ON_OPTIONS.map((option, index) => {
              const selected = option.id === currentId;
              const row = rowForOption(option);
              const refused = isOptionRefused(option);
              const said = (row?.eligible ? row.warning : row?.reason)?.trim();
              const words = said ? localizeInstantsInText(said) : undefined;
              const refusalReason = refused ? words : undefined;
              const warning = refused ? undefined : words;
              return (
                <button
                  key={option.id}
                  ref={(node) => {
                    optionRefs.current[index] = node;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-disabled={refused || undefined}
                  disabled={refused}
                  tabIndex={!refused && index === activeTabIndex ? 0 : -1}
                  data-run-on-option={option.id}
                  onClick={() => pick(option)}
                  onKeyDown={(event) => handleOptionKeyDown(event, index)}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-[9px] px-2.5 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11",
                    refused
                      ? cn("cursor-not-allowed text-muted-foreground", selected && ROW_CURRENT)
                      : cn("text-foreground", selected ? ROW_CURRENT : ROW_HOVER),
                  )}
                >
                  <OptionMark option={option} className={cn("size-4", refused && "opacity-50")} />
                  <span className="min-w-0 flex-1">
                    <span
                      className={cn(
                        "block truncate text-sm font-medium leading-tight",
                        refused && "text-muted-foreground",
                      )}
                    >
                      {option.label}
                    </span>
                    {refused ? (
                      refusalReason ? (
                        <span data-run-on-refusal className="block text-xs text-muted-foreground">
                          {refusalReason}
                        </span>
                      ) : option.note ? (
                        <span className="block truncate text-xs text-muted-foreground">{option.note}</span>
                      ) : null
                    ) : warning ? (
                      <span data-run-on-warning className="block text-xs text-muted-foreground">
                        {warning}
                      </span>
                    ) : option.note ? (
                      <span className="block truncate text-xs text-muted-foreground">{option.note}</span>
                    ) : null}
                  </span>
                  {selected ? (
                    <Check
                      className={cn("size-4 shrink-0", refused ? "text-muted-foreground" : "text-foreground")}
                      aria-hidden="true"
                    />
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </ResponsivePopover>
  );
}
