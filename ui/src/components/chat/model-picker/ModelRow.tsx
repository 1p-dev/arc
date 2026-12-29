import { useId, type KeyboardEvent } from "react";
import { AlertTriangle, Check, ChevronDown, Star, Zap } from "lucide-react";
import type { ModelChoice } from "@/monitors/hooks";
import type { AccountKind } from "@/lib/accountKind";
import { availabilityToneClasses } from "@/lib/modelAvailability";
import { modelNotRoutablePresentation } from "@/lib/notRoutable";
import { hasPoolPlacedRefusal } from "@/lib/pickerProviderState";
import { ExpandingBody } from "@/components/ui/ExpandingBody";
import { cn } from "@/lib/utils";
import { capabilityChips, modelDetailLines, modelDocsLink, type ModelRowFacts } from "./pickerRows";
import {
  CHIP_AGENTIC,
  CHIP_BAD,
  CHIP_BASE,
  CHIP_NEUTRAL,
  CHIP_OUTLINE,
  CHIP_WARN,
  MODEL_DESCRIPTION,
  OK_TEXT,
  ROW_CURRENT,
  ROW_HOVER,
  TEXT_11,
  TOUCH_REACH,
  WARN_TEXT,
} from "./pickerStyles";
import { ProviderLogo } from "./ProviderLogo";

/**
 * One model in the picker's right column (mock `.m`): the name with the
 * default star and, on the pinned row, the tick, the window and top effort on
 * the right,
 * the chips, the tagline, and a chevron that expands the details card under
 * the row (B56: expand, not info).
 *
 * The pick area and the chevron are sibling buttons, never one inside the
 * other. The pick button is the row's item in the list's roving focus;
 * ArrowRight reaches the chevron and ArrowLeft comes back.
 */
export function ModelRow({
  model,
  facts,
  accountKind,
  expanded,
  onToggleExpanded,
  highlighted,
  onPick,
  onApply,
  onCompact,
  onMoreDetails,
  tabStop,
  onFocusItem,
  providerLogo,
  routerPicks,
  hideUpstream,
  muted,
  groupOffInArc,
  runOnRefusal,
}: {
  model: ModelChoice;
  facts: ModelRowFacts;
  accountKind: AccountKind | undefined;
  expanded: boolean;
  onToggleExpanded: () => void;
  /** The row the bar's Use would apply (the draft), which wears the fill. */
  highlighted: boolean;
  /** A click: highlight the row. */
  onPick: () => void;
  /** Enter or a double click: highlight it and apply it, as Use does. */
  onApply: () => void;
  /** Set when the row is "Compaction needed": the click compacts instead. */
  onCompact?: () => void;
  /** Opens the full model information (grades, usage, routing switch). */
  onMoreDetails: () => void;
  tabStop: boolean;
  onFocusItem: () => void;
  /** Search results span providers: show whose model it is. */
  providerLogo?: { logo?: string; providerId: string; label: string };
  /** Two of a router's services serve this row: the router picks which account runs it. */
  routerPicks?: boolean;
  /** The row is shown in the group of the service its "via" tag names, so the tag is left out. */
  hideUpstream?: boolean;
  /** A model the catalogue doesn't know: shown greyer, still selectable (Frank, 30 Nov). */
  muted?: boolean;
  /** The provider group's placed account is switched off in Arc. */
  groupOffInArc?: boolean;
  /** Why the harness picked under Run on can't run this model, in the runtime's words. */
  runOnRefusal?: string;
}) {
  const detailsId = useId();
  const chips = capabilityChips(model, accountKind, { routerPicks, hideUpstream, harness: facts.harness, groupOffInArc });
  const compactCta = facts.tooSmall && !!onCompact;
  const unusable = facts.disabled || runOnRefusal !== undefined;
  const notRoutable = modelNotRoutablePresentation(model);
  const servingRefusalText =
    facts.servingRefusal && groupOffInArc && hasPoolPlacedRefusal(model)
      ? "Off in Arc. Switch it on in Accounts to use it."
      : facts.servingRefusal;

  const onRowKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "Enter") {
      // Enter applies; Space and a click only highlight (the button's own click).
      e.preventDefault();
      e.stopPropagation();
      if (compactCta) onCompact?.();
      else if (!unusable) onApply();
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      (e.currentTarget.parentElement?.querySelector("[data-picker-expand]") as HTMLElement | null)?.focus();
    }
  };
  const onExpandKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      (e.currentTarget.parentElement?.querySelector("[data-picker-item]") as HTMLElement | null)?.focus();
    }
  };

  return (
    <div
      data-model-row={facts.fullId}
      data-unclassified={muted || undefined}
      data-selected={facts.isSelected || undefined}
      data-highlighted={highlighted || undefined}
      className={cn(
        "relative rounded-[9px] transition-colors",
        highlighted ? ROW_CURRENT : !unusable && ROW_HOVER,
      )}
    >
      <button
        type="button"
        data-picker-item
        aria-current={facts.isSelected ? "true" : undefined}
        aria-pressed={highlighted}
        aria-disabled={unusable || undefined}
        tabIndex={tabStop ? 0 : -1}
        title={runOnRefusal ?? facts.title}
        onFocus={onFocusItem}
        onKeyDown={onRowKeyDown}
        onClick={() => {
          if (compactCta) onCompact?.();
          else if (!unusable) onPick();
        }}
        onDoubleClick={() => {
          if (!compactCta && !unusable) onApply();
        }}
        className={cn(
          "flex w-full flex-col gap-[3px] rounded-[9px] px-2 pb-2 pr-9 pt-[7px] text-left text-sm tracking-normal outline-none",
          unusable ? "cursor-default" : "cursor-pointer",
          "focus-visible:shadow-[inset_0_0_0_1.5px_hsl(var(--ring)/0.35)]",
        )}
      >
        {/* 22px tall, as the mock's top line is with its expander in flow. */}
        <span className="flex min-h-[22px] w-full items-center gap-1.5">
          {facts.isDefault && (
            <span title="What following routing gives this chat" className={cn("inline-flex", WARN_TEXT)}>
              <Star className="h-4 w-4" strokeWidth={1.75} aria-label="routing default" />
            </span>
          )}
          {providerLogo && (
            <ProviderLogo logo={providerLogo.logo} providerId={providerLogo.providerId} size="sm" title={providerLogo.label} />
          )}
          <span className={cn("min-w-0 truncate font-medium", (unusable || muted) && "text-muted-foreground")}>
            {facts.name}
          </span>
          {facts.isSelected && (
            <Check className={cn("h-4 w-4 shrink-0", OK_TEXT)} strokeWidth={2} aria-label="in use" />
          )}
          {facts.warn && (
            <span title={facts.warn} className={cn("inline-flex shrink-0", WARN_TEXT)}>
              <AlertTriangle className="h-3.5 w-3.5" aria-label="weak for agent work" />
            </span>
          )}
          <span className={cn("ml-auto shrink-0 whitespace-nowrap pl-2 tabular-nums text-muted-foreground", TEXT_11)}>
            {facts.spec}
          </span>
        </span>
        <span className={cn("flex flex-wrap gap-1", muted && "opacity-70")}>
          {facts.availability?.chip && (
            <span
              title={facts.availability.chip.title}
              className={cn(CHIP_BASE, availabilityToneClasses(facts.availability.chip.tone))}
            >
              {facts.availability.chip.text}
            </span>
          )}
          {facts.tooSmall && <span className={cn(CHIP_BASE, CHIP_BAD)}>Compaction needed</span>}
          {facts.retirement && (
            <span
              title={
                facts.retirement.past
                  ? `The provider shut this model down on ${facts.retirement.date}`
                  : `The provider shuts this model down on ${facts.retirement.date}`
              }
              className={cn(CHIP_BASE, CHIP_WARN)}
            >
              {facts.retirement.past ? "Retired" : "Retires"} {facts.retirement.date}
            </span>
          )}
          {chips.map((chip) => (
            <span
              key={chip.key}
              title={chip.title}
              className={cn(
                CHIP_BASE,
                chip.tone === "agentic" ? CHIP_AGENTIC : chip.tone === "warn" ? CHIP_WARN : CHIP_NEUTRAL,
              )}
            >
              {chip.tone === "fast" && <Zap className="mr-[3px] h-[11px] w-[11px]" aria-hidden />}
              {chip.label}
            </span>
          ))}
          {facts.isPinned && (
            <span
              title="Pinned to this chat. Choose Your routing, then Use, to un-pin."
              className={cn(CHIP_BASE, CHIP_OUTLINE)}
            >
              Pinned
            </span>
          )}
          {/* The one mark for a model Player One does not use by itself, from the runtime's verdict. A model in no
              chain is not that: Auto, a pick by need and a fallback may still choose it ("Also used automatically"). */}
          {notRoutable && (
            <span title={notRoutable.title} className={cn(CHIP_BASE, CHIP_OUTLINE)}>
              {notRoutable.chip}
            </span>
          )}
        </span>
        {facts.servedBy && !facts.switchedOffReason && (
          <span
            data-served-by
            className={cn("flex flex-wrap items-center gap-1.5 text-muted-foreground", TEXT_11)}
          >
            <span data-served-by-label className="truncate">
              Account: <span className="font-medium text-foreground/80">{facts.servedBy.label}</span>
            </span>
          </span>
        )}
        {facts.switchedOffReason && (
          <span
            data-switched-off-reason
            className="text-xs leading-[1.4] text-muted-foreground"
          >
            {facts.switchedOffReason}
          </span>
        )}
        {runOnRefusal && !facts.switchedOffReason && (
          <span data-run-on-refusal className="text-xs leading-[1.4] text-muted-foreground">
            {runOnRefusal}
          </span>
        )}
        {servingRefusalText && !facts.switchedOffReason && !runOnRefusal && (
          <span
            data-serving-refusal
            className="text-xs leading-[1.4] text-muted-foreground"
          >
            {servingRefusalText}
          </span>
        )}
        {model.tagline && !facts.switchedOffReason && !facts.servingRefusal && !runOnRefusal && (
          <span className={MODEL_DESCRIPTION}>{model.tagline}</span>
        )}
      </button>
      <button
        type="button"
        data-picker-expand
        tabIndex={-1}
        aria-expanded={expanded}
        aria-controls={detailsId}
        aria-label={`${expanded ? "Hide" : "Show"} details for ${facts.name}`}
        title={expanded ? "Hide details" : "Show details"}
        onKeyDown={onExpandKeyDown}
        onClick={onToggleExpanded}
        className={cn(
          "absolute right-2 top-[6px] grid h-[22px] w-[22px] place-items-center rounded-[6px] text-muted-foreground outline-none transition-colors",
          "hover:bg-background hover:text-foreground focus-visible:bg-background focus-visible:text-foreground",
          expanded && "text-foreground",
        )}
      >
        {/* Up to the row's top edge and short of its right one, so the reach
            never spills out of the scrolling list. */}
        <span aria-hidden className={cn(TOUCH_REACH, "-bottom-2.5 -left-2.5 -right-2 -top-1.5")} />
        <ChevronDown
          className={cn("h-3.5 w-3.5 transition-transform duration-150 motion-reduce:transition-none", expanded && "rotate-180")}
          aria-hidden
        />
      </button>
      {/* The fill runs 8px under an open card, as the mock's `.m` padding keeps it: inside what opens, so it comes and
          goes with the card. */}
      <ExpandingBody open={expanded} className="pb-2">
        <ModelDetails
          id={detailsId}
          name={facts.name}
          model={model}
          accountKind={accountKind}
          harness={facts.harness}
          groupOffInArc={groupOffInArc}
          onMoreDetails={onMoreDetails}
        />
      </ExpandingBody>
    </div>
  );
}

/** Mock `.learn`: a 12px underlined link in the text colour. */
const DETAILS_LINK =
  "text-xs leading-[1.45] text-foreground underline underline-offset-[3px] outline-none focus-visible:shadow-[0_0_0_2px_hsl(var(--ring)/0.3)]";

/** Mock `.det`: the expanded card, from the catalogue fields on the wire. It
 *  sits 9px under the tagline (the row's 8px padding and 1px), as the mock's
 *  3px gap and 6px margin put it. */
function ModelDetails({
  id,
  name,
  model,
  accountKind,
  harness,
  groupOffInArc,
  onMoreDetails,
}: {
  id: string;
  name: string;
  model: ModelChoice;
  accountKind: AccountKind | undefined;
  harness: boolean;
  groupOffInArc?: boolean;
  onMoreDetails: () => void;
}) {
  const lines = modelDetailLines(model, accountKind, undefined, { harness, groupOffInArc });
  const docs = modelDocsLink(model);
  return (
    <div
      id={id}
      className="mx-2 mt-px rounded-[9px] bg-background px-2.5 py-2 shadow-[inset_0_0_0_1px_hsl(var(--input))]"
    >
      <dl className="grid grid-cols-[86px_1fr] gap-x-2.5 gap-y-[3px] text-xs leading-[1.45]">
        {lines.map((line) => (
          <div key={line.term} className="contents">
            <dt className="text-muted-foreground">{line.term}</dt>
            <dd className={cn("m-0", line.tone === "warn" && WARN_TEXT)}>{line.value}</dd>
          </div>
        ))}
      </dl>
      {/* Mock `.learn`, then the way to everything the card leaves out
          (grades, usage, routing switch, the exact id). */}
      <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3">
        {docs && (
          <a
            href={docs}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Learn more about ${name} (opens in a new tab)`}
            className={DETAILS_LINK}
          >
            Learn more ↗
          </a>
        )}
        <button type="button" onClick={onMoreDetails} className={DETAILS_LINK}>
          All details
        </button>
      </div>
    </div>
  );
}
