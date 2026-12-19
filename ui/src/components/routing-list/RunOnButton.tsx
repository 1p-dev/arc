import { Check, ChevronDown, Sparkles } from "lucide-react";
import { useRef, useState, type KeyboardEvent } from "react";
import { CHIP_BASE, CHIP_NEUTRAL, ROW_CURRENT, ROW_HOVER } from "@/components/chat/model-picker/pickerStyles";
import { ResponsivePopover } from "@/components/ui/responsive-popover";
import { CHAIN_ENTRY_AUTO_HARNESS_TOKEN, type ChainEntryHarness } from "@/lib/chainEntry";
import { RUN_ON_OPTIONS, runOnOption, type RunOnOption } from "@/lib/chainEntryHarness";
import { cn } from "@/lib/utils";
import { HarnessLogo } from "@/pages/admin/harnesses/HarnessVisualParts";

export interface RunOnButtonProps {
  /** Human-readable model name for accessible labels. */
  modelName: string;
  /** The entry's harness preference (`undefined` / `null` means Auto). */
  harness: ChainEntryHarness | null;
  /** Called with a canonical harness id, or `null` for Auto. */
  onChange: (harness: ChainEntryHarness | null) => void;
  disabled?: boolean;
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
export function RunOnButton({ modelName, harness, onChange, disabled = false }: RunOnButtonProps) {
  const [open, setOpen] = useState(false);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const current = runOnOption(harness ?? undefined);
  const currentId = harness ?? CHAIN_ENTRY_AUTO_HARNESS_TOKEN;

  const pick = (option: RunOnOption) => {
    onChange(option.id === CHAIN_ENTRY_AUTO_HARNESS_TOKEN ? null : option.id);
    setOpen(false);
  };

  const handleOptionKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const count = RUN_ON_OPTIONS.length;
    let nextIndex: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = (index + 1) % count;
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIndex = (index - 1 + count) % count;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = count - 1;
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
          <div
            role="radiogroup"
            aria-label={`Choose where to run ${modelName}`}
            className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain py-0.5"
          >
            {RUN_ON_OPTIONS.map((option, index) => {
              const selected = option.id === currentId;
              return (
                <button
                  key={option.id}
                  ref={(node) => {
                    optionRefs.current[index] = node;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  tabIndex={selected ? 0 : -1}
                  data-run-on-option={option.id}
                  onClick={() => pick(option)}
                  onKeyDown={(event) => handleOptionKeyDown(event, index)}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-[9px] px-2.5 py-1.5 text-left text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11",
                    selected ? ROW_CURRENT : ROW_HOVER,
                  )}
                >
                  <OptionMark option={option} className="size-4" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium leading-tight">{option.label}</span>
                    {option.note ? (
                      <span className="block truncate text-xs text-muted-foreground">{option.note}</span>
                    ) : null}
                  </span>
                  {selected ? <Check className="size-4 shrink-0 text-foreground" aria-hidden="true" /> : null}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </ResponsivePopover>
  );
}
