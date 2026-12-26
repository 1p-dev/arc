import { useId, useRef, type KeyboardEvent } from "react";
import { AlertTriangle, Check, ChevronDown, Info, Sparkles } from "lucide-react";
import { HarnessLogo } from "@/pages/admin/harnesses/HarnessVisualParts";
import { Notice, NoticeText } from "@/components/ui/notice";
import { localizeInstantsInText } from "@/lib/modelAvailability";
import { cn } from "@/lib/utils";
import {
  CHIP_BASE,
  CHIP_NEUTRAL,
  FAINT_SCROLL,
  GROUP_LABEL,
  OK_TEXT,
  ROW_BASE,
  ROW_CURRENT,
  ROW_HOVER,
  TEXT_11,
} from "./pickerStyles";
import {
  PICKER_RUN_ON_HARNESSES,
  refusedOverOwnSignIn,
  runOnHarnessDisplayName,
  type EligibleHarnessDisplayExtras,
  type EligibleHarnessWireRow,
  type EligibleHarnessesResponse,
  type RunOnChoice,
} from "./useEligibleHarnesses";

const HOST_UNFENCED_WARNING =
  "On this computer it can reach files outside its folder, with this agent's full access.";

const NO_HARNESSES: ReadonlySet<string> = new Set();

const SUPPORTED_HARNESS_SET: ReadonlySet<string> = new Set(PICKER_RUN_ON_HARNESSES);

function defaultDisplayExtras(
  harness: string,
  opts: { antigravityDetail?: string; showHostWarning: boolean; poolApplies: boolean },
): EligibleHarnessDisplayExtras {
  const poolDetail = opts.poolApplies ? { detail: "Uses this pool's accounts" } : {};
  switch (harness) {
    case "arc":
      return { label: "Arc", detail: "Chat, agents and tools in Arc" };
    case "claude":
      return {
        label: "Claude Code",
        ...poolDetail,
        ...(opts.showHostWarning ? { hostWarning: HOST_UNFENCED_WARNING } : {}),
      };
    case "codex":
      return {
        label: "Codex",
        ...poolDetail,
        ...(opts.showHostWarning ? { hostWarning: HOST_UNFENCED_WARNING } : {}),
      };
    case "antigravity":
      return {
        label: "Antigravity",
        ...(opts.antigravityDetail ? { detail: opts.antigravityDetail } : {}),
      };
    default:
      return { label: runOnHarnessDisplayName(harness) };
  }
}

/**
 * Filter `routing.eligibleHarnesses` rows to the four harnesses shown in the new-chat picker:
 * Arc, Claude Code, Codex always appear (dimmed when refused); Antigravity appears only when
 * eligible (i.e. the pool holds its sign-in), when only the model is in the way, or, dimmed with its reason, when only
 * the coder's own sign-in or its computer's approval for this agent stops it. Kimi, OpenCode, and Copilot are omitted
 * here.
 */
function visiblePickerHarnesses(
  rows: readonly EligibleHarnessWireRow[],
  refusedForModel: ReadonlySet<string>,
): EligibleHarnessWireRow[] {
  const byId = new Map<string, EligibleHarnessWireRow>();
  for (const row of rows) {
    if (!SUPPORTED_HARNESS_SET.has(row.harness)) continue;
    const shownRefused =
      refusedForModel.has(row.harness) ||
      refusedOverOwnSignIn(row) ||
      row.code === "ordinary_agent_computer_not_approved";
    if (row.harness === "antigravity" && !row.eligible && !shownRefused) continue;
    byId.set(row.harness, {
      ...row,
      ...(row.reason ? { reason: localizeInstantsInText(row.reason) } : {}),
      ...(row.warning ? { warning: localizeInstantsInText(row.warning) } : {}),
    });
  }
  const ordered: EligibleHarnessWireRow[] = [];
  for (const id of PICKER_RUN_ON_HARNESSES) {
    const row = byId.get(id);
    if (row) ordered.push(row);
  }
  return ordered;
}

/**
 * "Run on" harness selector seated inside `ModelPickerPanel` above `ModelUseBar`
 * for chats that have not started yet.
 * Reuses the picker's own row geometry (`ROW_BASE`), soft-tint active surface (`ROW_CURRENT`),
 * `GROUP_LABEL`, `CHIP_BASE`, `HarnessLogo`, and `Notice`, with no nested containers.
 */
export function RunOnPickerSection({
  data,
  loading = false,
  error = null,
  usualPlace,
  poolApplies,
  antigravityDetail,
  showHostWarning = true,
  displayExtras,
  refusedForModel = NO_HARNESSES,
  value,
  open,
  onToggleOpen,
  onChange,
  compact = false,
}: {
  data: EligibleHarnessesResponse | null;
  loading?: boolean;
  error?: string | null;
  /** Where a chat left on Auto starts; left out when that isn't known, and then not named. */
  usualPlace?: string;
  /**
   * The runtime's answer names a pool, so Claude Code and Codex use its accounts. Not read from `data.pool`: the panel
   * leaves that out while Arc is highlighted and another pool pays there.
   */
  poolApplies: boolean;
  antigravityDetail?: string;
  /** True for ordinary agents running on host Claude Code / Codex (D-1220 plain folder warning). */
  showHostWarning?: boolean;
  displayExtras?: Record<string, EligibleHarnessDisplayExtras>;
  /** Harnesses refused only because of the highlighted model: they can be picked, and show the reason. */
  refusedForModel?: ReadonlySet<string>;
  value: RunOnChoice;
  open: boolean;
  onToggleOpen: () => void;
  onChange: (next: RunOnChoice) => void;
  compact?: boolean;
}) {
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listId = useId();
  const radioFocusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
  const sectionClass =
    "shrink-0 border-t border-input bg-popover px-3 py-2 [container-type:inline-size] [container-name:run-on-section]";

  // Failed read or missing pool: show the error / read's own reason, never a default list.
  if (error) {
    return (
      <div data-run-on-section className={sectionClass}>
        <div className="mb-1.5 flex items-center gap-2 px-1">
          <span className={cn(GROUP_LABEL, "p-0 uppercase tracking-[0.04em]")}>Run on</span>
        </div>
        <Notice tone="danger" compact data-run-on-error>
          <NoticeText>{localizeInstantsInText(error)}</NoticeText>
        </Notice>
      </div>
    );
  }

  if (!data) {
    return (
      <div data-run-on-section className={sectionClass}>
        <div className="flex items-center justify-between gap-2 px-1">
          <button
            type="button"
            data-run-on-toggle
            aria-expanded={open}
            aria-controls={listId}
            onClick={onToggleOpen}
            className="relative inline-flex min-h-8 flex-1 items-center justify-between gap-2 rounded-[9px] px-1.5 py-1 text-left text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className={cn(GROUP_LABEL, "p-0 uppercase tracking-[0.04em]")}>Run on</span>
              <span className="truncate text-sm font-medium text-foreground">
                {value === "auto" ? "Auto" : runOnHarnessDisplayName(value)}
              </span>
              {loading ? (
                <span className={cn("truncate text-muted-foreground", TEXT_11)}>Checking…</span>
              ) : null}
            </span>
            <ChevronDown
              className={cn(
                "h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform",
                open && "rotate-180",
              )}
              aria-hidden="true"
            />
          </button>
        </div>
        {open && loading ? (
          <p
            id={listId}
            data-run-on-loading
            className={cn("mt-1 px-2.5 py-1 text-muted-foreground", TEXT_11)}
          >
            Checking available harnesses…
          </p>
        ) : null}
      </div>
    );
  }

  const visibleHarnesses = visiblePickerHarnesses(data.harnesses, refusedForModel);
  const extrasFor = (harness: string): EligibleHarnessDisplayExtras => ({
    ...defaultDisplayExtras(harness, { antigravityDetail, showHostWarning, poolApplies }),
    ...displayExtras?.[harness],
  });

  const selectedRow =
    value === "auto" ? null : (visibleHarnesses.find((row) => row.harness === value) ?? null);
  const selectedExtras = selectedRow ? extrasFor(selectedRow.harness) : undefined;
  const selectedLabel = selectedRow
    ? (selectedExtras?.label ?? runOnHarnessDisplayName(selectedRow.harness))
    : value === "auto"
      ? "Auto"
      : runOnHarnessDisplayName(value);
  const isExternalSelected =
    selectedRow !== null && selectedRow.eligible && selectedRow.harness !== "arc";

  const canPick = (item: EligibleHarnessWireRow) => item.eligible || refusedForModel.has(item.harness);
  const pickableHarnesses = visibleHarnesses.filter(canPick);
  // Group refused harnesses by shared refusal reason so the runtime's sentence renders once under the group.
  const dimmedGroups: Array<{ reason?: string; items: EligibleHarnessWireRow[] }> = [];
  for (const item of visibleHarnesses) {
    if (canPick(item)) continue;
    const key = item.reason?.trim() || undefined;
    const existing = dimmedGroups.find((group) => group.reason === key);
    if (existing) {
      existing.items.push(item);
    } else {
      dimmedGroups.push({ reason: key, items: [item] });
    }
  }

  // Roving tab stop across the options that can be picked: Auto, then the pickable harnesses.
  // While reloading after a model/pool change, keep only Auto selectable so stale rows cannot be picked.
  const selectableIds: RunOnChoice[] = loading
    ? ["auto"]
    : ["auto", ...pickableHarnesses.map((item) => item.harness)];
  const activeTabStop: RunOnChoice = selectableIds.includes(value) ? value : "auto";

  const handleRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const count = selectableIds.length;
    if (count <= 1) return;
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
    const nextId = selectableIds[nextIndex];
    onChange(nextId);
    optionRefs.current[nextIndex]?.focus();
  };

  const hasFooterNotes = isExternalSelected;

  return (
    <div data-run-on-section className={sectionClass}>
      <div className="flex items-center justify-between gap-2 px-1">
        <button
          type="button"
          data-run-on-toggle
          aria-expanded={open}
          aria-controls={listId}
          onClick={onToggleOpen}
          className="relative inline-flex min-h-8 flex-1 items-center justify-between gap-2 rounded-[9px] px-1.5 py-1 text-left text-xs transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
        >
          <span className="flex min-w-0 items-center gap-2">
            <span className={cn(GROUP_LABEL, "p-0 uppercase tracking-[0.04em]")}>Run on</span>
            <span className="truncate text-sm font-medium text-foreground">{selectedLabel}</span>
            <span
              className={cn(
                "hidden truncate text-muted-foreground [@container_run-on-section_(width>=460px)]:inline",
                TEXT_11,
              )}
            >
              {loading
                ? "Checking…"
                : selectedRow
                  ? selectedExtras?.detail ||
                    (selectedRow.harness === "arc"
                      ? "Chat, agents and tools in Arc"
                      : (data.pool?.name ?? ""))
                  : usualPlace
                    ? `This agent's usual place (${usualPlace})`
                    : "This agent's usual place"}
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5">
            {data.pool?.name ? (
              <span className={cn(CHIP_BASE, CHIP_NEUTRAL)}>{data.pool.name}</span>
            ) : null}
            <ChevronDown
              className={cn(
                "h-3.5 w-3.5 text-muted-foreground transition-transform",
                open && "rotate-180",
              )}
              aria-hidden="true"
            />
          </span>
        </button>
      </div>

      {open ? (
        <>
          <div
            id={listId}
            role="radiogroup"
            aria-label="Run this chat on"
            aria-busy={loading || undefined}
            data-run-on-list
            className={cn(
              "mt-1.5 space-y-0.5 overflow-y-auto",
              FAINT_SCROLL,
              compact
                ? hasFooterNotes
                  ? "max-h-[26vh]"
                  : "max-h-[34vh]"
                : hasFooterNotes
                  ? "max-h-[min(196px,25vh)]"
                  : "max-h-[min(240px,30vh)]",
            )}
          >
            {/* Auto */}
            <button
              ref={(node) => {
                optionRefs.current[0] = node;
              }}
              type="button"
              role="radio"
              aria-checked={value === "auto"}
              tabIndex={activeTabStop === "auto" ? 0 : -1}
              data-run-on-option="auto"
              onClick={() => onChange("auto")}
              onKeyDown={(event) => handleRadioKeyDown(event, 0)}
              className={cn(
                ROW_BASE,
                radioFocusRing,
                "[@media(pointer:coarse)]:min-h-11",
                value === "auto" ? ROW_CURRENT : ROW_HOVER,
              )}
            >
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] bg-[hsl(var(--tile-chip))] text-foreground">
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex items-center gap-1.5">
                  <span className="font-medium text-foreground">Auto</span>
                </span>
                <span className={cn("text-muted-foreground", TEXT_11)}>
                  This agent&apos;s usual place
                </span>
              </span>
              {value === "auto" ? (
                <Check
                  className={cn("h-4 w-4 shrink-0", OK_TEXT)}
                  strokeWidth={2}
                  aria-hidden="true"
                />
              ) : null}
            </button>

            {/* Harnesses that can be picked, from routing.eligibleHarnesses (Arc first) */}
            {pickableHarnesses.map((item, idx) => {
              const extras = extrasFor(item.harness);
              const label = extras.label ?? runOnHarnessDisplayName(item.harness);
              const selected = value === item.harness;
              const selectableIndex = idx + 1;
              return (
                <button
                  key={item.harness}
                  ref={(node) => {
                    optionRefs.current[selectableIndex] = node;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-disabled={loading || undefined}
                  disabled={loading}
                  tabIndex={!loading && activeTabStop === item.harness ? 0 : -1}
                  data-run-on-option={item.harness}
                  onClick={() => {
                    if (!loading) onChange(item.harness);
                  }}
                  onKeyDown={(event) => handleRadioKeyDown(event, selectableIndex)}
                  className={cn(
                    ROW_BASE,
                    radioFocusRing,
                    "items-start py-1.5 [@media(pointer:coarse)]:min-h-11",
                    loading ? "cursor-wait opacity-60" : selected ? ROW_CURRENT : ROW_HOVER,
                  )}
                >
                  <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] bg-[hsl(var(--tile-chip))] text-foreground">
                    {item.harness === "arc" ? (
                      <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <HarnessLogo id={item.harness} name={label} className="h-3.5 w-3.5" />
                    )}
                  </span>

                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className={cn("font-medium", item.eligible ? "text-foreground" : "text-muted-foreground")}>
                        {label}
                      </span>
                      {item.harness === "arc" ? (
                        <span className={cn(CHIP_BASE, CHIP_NEUTRAL)}>Built-in</span>
                      ) : null}
                    </span>

                    {extras.detail ? (
                      <span className={cn("mt-0.5 text-muted-foreground", TEXT_11)}>
                        {extras.detail}
                      </span>
                    ) : null}
                    {item.warning ? (
                      <span
                        data-run-on-warning
                        className={cn("mt-0.5 text-muted-foreground", TEXT_11)}
                      >
                        {item.warning}
                      </span>
                    ) : null}
                    {!item.eligible && item.reason?.trim() ? (
                      <span data-run-on-model-refusal className={cn("mt-0.5 text-muted-foreground", TEXT_11)}>
                        {item.reason.trim()}
                      </span>
                    ) : null}
                  </span>

                  {selected ? (
                    <Check
                      className={cn("mt-0.5 h-4 w-4 shrink-0", OK_TEXT)}
                      strokeWidth={2}
                      aria-hidden="true"
                    />
                  ) : null}
                </button>
              );
            })}

            {/* Refused harnesses: dimmed rows with no per-row sentence, followed by one quiet line per dimmed group */}
            {dimmedGroups.map((group, groupIndex) => {
              const reasonId = group.reason ? `run-on-refusal-${groupIndex}` : undefined;
              return (
                <div
                  key={group.reason ?? `dimmed-${groupIndex}`}
                  data-run-on-dimmed-group
                  className="space-y-0.5"
                >
                  {group.items.map((item) => {
                    const extras = extrasFor(item.harness);
                    const label = extras.label ?? runOnHarnessDisplayName(item.harness);
                    return (
                      <button
                        key={item.harness}
                        type="button"
                        role="radio"
                        aria-checked={false}
                        aria-disabled={true}
                        aria-describedby={reasonId}
                        disabled={true}
                        tabIndex={-1}
                        data-run-on-option={item.harness}
                        className={cn(
                          ROW_BASE,
                          "cursor-not-allowed items-center py-1.5 text-muted-foreground [@media(pointer:coarse)]:min-h-11",
                        )}
                      >
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] bg-[hsl(var(--tile-chip))]/60 text-muted-foreground">
                          {item.harness === "arc" ? (
                            <Sparkles className="h-3.5 w-3.5 opacity-50" aria-hidden="true" />
                          ) : (
                            <HarnessLogo
                              id={item.harness}
                              name={label}
                              className="h-3.5 w-3.5 opacity-50"
                            />
                          )}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-medium text-muted-foreground">
                          {label}
                        </span>
                      </button>
                    );
                  })}
                  {group.reason ? (
                    <p
                      id={reasonId}
                      data-run-on-refusal-note
                      className="px-2 pb-1 pt-0.5 text-[11px] leading-[1.45] text-muted-foreground"
                    >
                      {group.reason}
                    </p>
                  ) : null}
                </div>
              );
            })}
          </div>

          {isExternalSelected && selectedExtras?.hostWarning ? (
            <Notice tone="warning" accent data-run-on-host-warning className="mt-1.5 py-2 text-xs">
              <AlertTriangle aria-hidden="true" />
              <NoticeText>{selectedExtras.hostWarning}</NoticeText>
            </Notice>
          ) : null}

          {isExternalSelected ? (
            <p
              data-run-on-external-note
              className="mt-1 flex items-center gap-1.5 px-2 pt-0.5 text-[11px] leading-[1.45] text-muted-foreground"
            >
              <Info className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                Keeps its memory and instructions. Arc&apos;s skills don&apos;t load there.
              </span>
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
