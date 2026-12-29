import { useRef, type KeyboardEvent, type ReactNode } from "react";
import { Hourglass, Zap } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import type { ModelEffortSpec } from "@/monitors/hooks";
import { effortName, effortShape } from "@/lib/effort";
import { effortLevelNote, modelEffortNote, thinkingNote } from "@/lib/effort-notes";
import { fastModeHasEffect } from "@/lib/fastModeCost";
import { cn } from "@/lib/utils";
import { useNearestStop } from "./useNearestStop";
import { CHIP_BASE, CHIP_NEUTRAL, CHIP_TONE, TEXT_11, WARN_SWITCH, WARN_TEXT } from "./pickerStyles";

/**
 * The effort area at the bottom of the picker (B53), in the four shapes of
 * B55, for the model the chat runs on now:
 *
 * - none: the model answers without a thinking step; one line says so.
 * - fixed: its one level and the row's note.
 * - switch: off plus one level, as a Thinking switch ("Auto" when adaptive).
 * - bar: the levels as stops on a track, a radiogroup, the recommended one
 *   (the catalogue's `default`) marked, and the level the chat's route sets
 *   labelled "route" under its stop, as the old menu tagged it.
 *
 * Fast sits in the head when the row has it, with what it costs in words
 * beside it, the row's note under the control, and while a change waits for
 * the next turn an hourglass says so.
 * Picking applies through ChatModelContext like every other change.
 */
export function EffortControl({
  modelName,
  spec,
  level,
  routeLevel,
  harnessName,
  fast,
  fastCost,
  pendingApply,
  onPick,
  onFast,
  compact = false,
}: {
  modelName: string;
  spec: ModelEffortSpec | undefined;
  level: string | null;
  /** The level this chat's route sets for the model (a chain entry's own
   *  level, never an effort default), when it sets one. */
  routeLevel: string | null;
  /** Display name of the coding harness when this chat runs on one: shown when no stop is set (Automatic). */
  harnessName?: string;
  fast: boolean;
  /** What Fast costs here (lib/fastModeCost.ts). Turning Fast on tells the server its cost was shown, so without this
   *  line there is no switch: where Fast does nothing, or Auto will pick the model. */
  fastCost?: string;
  pendingApply: boolean;
  onPick: (level: string) => void;
  onFast: (on: boolean) => void;
  /** The phone sheet: a little tighter. */
  compact?: boolean;
}) {
  const shape = effortShape(spec);
  // The whole area answers a click: it moves the bar to the nearest stop.
  const nearest = useNearestStop(spec?.levels ?? [], onPick, shape === "bar");
  const hasFast = spec?.toggles?.fast === true && Boolean(fastCost);
  const modelNote = modelEffortNote(spec?.note, hasFast);
  const recommended = spec && spec.levels.length > 1 ? spec.default : null;
  // The route's tag wins when its level is also the catalogue's default, as
  // the old menu's "route" tag did.
  const tag =
    level && routeLevel && level === routeLevel
      ? "Set by your route"
      : level && level === recommended
        ? "Recommended"
        : null;

  const head = (value: string, label: "Effort" | "Thinking") => (
    <div className="flex min-h-[22px] flex-wrap items-center gap-x-2 gap-y-1 text-sm tracking-normal">
      <span>{label}</span>
      {value ? <b className="font-semibold">{value}</b> : null}
      {tag && <span className={cn(CHIP_BASE, CHIP_NEUTRAL)}>{tag}</span>}
      <span className="min-w-0 truncate text-muted-foreground">for {modelName}</span>
      <span className="flex-1" />
      {hasFast && (
        // Mock `.toggle`: the glyph stays muted when fast is on; only the
        // switch and the trigger's glyph turn amber. On a phone the switch has
        // a row of its own, and the cost starts at that row's left edge.
        <label className="ml-auto inline-flex min-w-0 items-center gap-2 text-xs text-muted-foreground max-sm:w-full">
          <span data-fast-cost className={cn("min-w-0 flex-1", TEXT_11)}>
            {fastCost}
          </span>
          <Zap className="h-4 w-4 shrink-0" aria-hidden />
          Fast
          <Switch
            size="sm"
            checked={fast}
            // Where Fast does nothing it can only be turned off; the line beside it says why.
            disabled={!fast && !fastModeHasEffect(fastCost)}
            onCheckedChange={(on) => onFast(on)}
            aria-label={`Fast mode. ${fastCost}`}
            className={WARN_SWITCH}
          />
        </label>
      )}
    </div>
  );

  const pending = pendingApply ? (
    <p className={cn("mt-1.5 flex items-center gap-1.5 px-0.5 text-[11px]", WARN_TEXT)}>
      <Hourglass className="h-3 w-3" aria-hidden />
      Your change applies from the next turn.
    </p>
  ) : null;
  const note = (text: string | null | undefined) =>
    text ? <p className="mx-0.5 mt-1.5 text-[11px] text-muted-foreground">{text}</p> : null;

  let body: ReactNode = null;
  if (shape === "none" || shape === "unknown") {
    body = (
      <>
        {head("None", "Effort")}
        {note(
          shape === "none"
            ? "This model answers without a thinking step, so there is no effort to set."
            : "Arc has no effort settings for this model.",
        )}
      </>
    );
  } else if (shape === "fixed" && spec) {
    body = (
      <>
        {head(effortName(spec.levels[0]), "Effort")}
        {note(modelNote || "This model has one effort level.")}
      </>
    );
  } else if (shape === "switch" && spec) {
    const onLevel = spec.levels.find((l) => l !== "off") ?? spec.levels[0];
    const on = level !== "off";
    body = (
      <>
        {head(on ? (onLevel === "adaptive" ? "Auto" : "On") : "Off", "Thinking")}
        <div className="mt-1.5 flex items-center gap-2.5 px-0.5 py-1">
          <span className="min-w-0 flex-1 text-sm tracking-normal">
            Let the model think before it answers
            {/* TEXT_11: the 14px line's 20px would otherwise win. */}
            <span className={cn("block text-muted-foreground", TEXT_11)}>
              {onLevel === "adaptive"
                ? "It decides how long to think on each turn"
                : `Thinks at ${effortName(onLevel)} effort`}
            </span>
          </span>
          <Switch
            size="sm"
            checked={on}
            onCheckedChange={(next) => onPick(next ? onLevel : "off")}
            aria-label="Thinking"
          />
        </div>
        {/* What the switch's state means, then the model's own caveat. */}
        <p data-effort-note className="mx-0.5 mt-1.5 text-[11px] text-muted-foreground">
          {thinkingNote(on)}
          {modelNote ? ` ${modelNote}` : ""}
        </p>
      </>
    );
  } else if (spec) {
    body = (
      <>
        {head(level ? effortName(level) : harnessName ? "Automatic" : "", "Effort")}
        <EffortBar
          modelName={modelName}
          levels={spec.levels}
          level={level}
          recommended={recommended}
          routeLevel={routeLevel && spec.levels.includes(routeLevel) ? routeLevel : null}
          onPick={onPick}
          compact={compact}
        />
        {/* The line is for the level the bar is on, so it changes as the bar moves. */}
        <p data-effort-note className="mx-0.5 mt-1.5 text-[11px] text-muted-foreground">
          {!level && harnessName ? `Automatic leaves it to ${harnessName}.` : effortLevelNote(level)}
          {modelNote ? ` ${modelNote}` : ""}
        </p>
      </>
    );
  }

  return (
    <div
      ref={nearest.ref}
      data-effort-shape={shape}
      {...nearest.handlers}
      className={cn(
        "mt-1.5 border-t border-input",
        // A horizontal drag on the bar is the bar's; the page still scrolls up and down.
        shape === "bar" && "touch-pan-y",
        compact ? "px-3 pb-3 pt-2.5" : "px-2.5 pb-2 pt-2.5",
      )}
    >
      {body}
      {pending}
    </div>
  );
}

/**
 * The bar: a radiogroup of stops on a track, one tab stop (the chosen level),
 * arrow keys move and choose, Home and End jump. The fill runs to the chosen
 * stop; the recommended level's tick carries a dot, and the route's level has
 * a small muted "route" under its tick, so the stop the route would use stays
 * findable after the operator moves off it.
 */
function EffortBar({
  modelName,
  levels,
  level,
  recommended,
  routeLevel,
  onPick,
  compact,
}: {
  modelName: string;
  levels: string[];
  level: string | null;
  recommended: string | null;
  routeLevel: string | null;
  onPick: (level: string) => void;
  compact: boolean;
}) {
  const groupRef = useRef<HTMLDivElement>(null);
  const n = levels.length;
  const idx = level ? Math.max(0, levels.indexOf(level)) : -1;
  const pct = (i: number) => (n <= 1 ? 0 : (i / (n - 1)) * 100);

  const move = (to: number) => {
    const next = Math.min(n - 1, Math.max(0, to));
    onPick(levels[next]);
    groupRef.current?.querySelectorAll<HTMLButtonElement>("[role=radio]")[next]?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const from = idx < 0 ? 0 : idx;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") move(from + 1);
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") move(from - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(n - 1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div className={compact ? "mx-3" : "mx-2"}>
      <div
        ref={groupRef}
        role="radiogroup"
        aria-label={`Effort for ${modelName}`}
        onKeyDown={onKeyDown}
        className="relative mt-3.5 h-6"
      >
        <span aria-hidden className={cn("absolute inset-x-0 top-[9px] h-1.5 rounded-full", CHIP_TONE)} />
        <span
          aria-hidden
          className="absolute left-0 top-[9px] h-1.5 rounded-full bg-primary transition-[width] duration-150 ease-out motion-reduce:transition-none"
          style={{ width: `${idx < 0 ? 0 : pct(idx)}%` }}
        />
        {levels.map((l, i) => {
          const checked = i === idx;
          const marks = [
            l === recommended ? "recommended" : null,
            l === routeLevel ? "set by your route" : null,
          ].filter(Boolean);
          return (
            <button
              key={l}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-label={`${effortName(l)}${marks.length > 0 ? ` (${marks.join(", ")})` : ""}`}
              tabIndex={checked || (idx < 0 && i === 0) ? 0 : -1}
              onClick={() => onPick(l)}
              data-level={l}
              className="group absolute top-0 -ml-3 grid h-6 w-6 place-items-center rounded-full [corner-shape:round] outline-none focus-visible:shadow-[0_0_0_2px_hsl(var(--ring)/0.35)]"
              style={{ left: `${pct(i)}%` }}
            >
              <span
                aria-hidden
                className={cn(
                  "block rounded-full [corner-shape:round]",
                  checked
                    ? "h-[18px] w-[18px] bg-popover shadow-[0_1px_4px_rgb(0_0_0/0.25),inset_0_0_0_1px_hsl(var(--input))]"
                    : i <= idx
                      ? "h-1.5 w-1.5 bg-primary-foreground"
                      : "h-1.5 w-1.5 bg-muted-foreground/55",
                )}
              />
            </button>
          );
        })}
      </div>
      <div
        aria-hidden
        className={cn("relative mt-1 text-[11px] text-muted-foreground", routeLevel ? "h-[30px]" : "h-[18px]")}
      >
        {levels.map((l, i) => (
          <span
            key={l}
            className={cn(
              "absolute flex -translate-x-1/2 flex-col items-center whitespace-nowrap",
              i === idx && "font-medium text-foreground",
            )}
            style={{ left: `${pct(i)}%` }}
          >
            <span>
              {effortName(l)}
              {l === recommended ? " ·" : ""}
            </span>
            {l === routeLevel && (
              <span data-route-mark className="text-[10px] font-normal leading-3 text-muted-foreground">
                route
              </span>
            )}
          </span>
        ))}
      </div>
    </div>
  );
}
