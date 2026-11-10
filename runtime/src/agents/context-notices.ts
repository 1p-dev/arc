import { type InputProvenance, readHttpApiSourceChannel } from "../sessions/input-provenance.js";
import type { CompactionBoundaries } from "./compaction-boundaries.js";
import type { CompactionGenerationScan } from "./compaction-generation.js";
import { compactionPoint, deliverInBackground, describeContextFill, formatTokens } from "./compaction-warning.js";
import type { DeliverSessionInputParams, DeliverSessionInputResult } from "./session-input/types.js";

/**
 * Context notices: the session is told, as a hidden typed system entry, when
 * its context first passes 60%, 80% and 90% of the point where automatic
 * compaction starts (private-repo/1p/plans/compaction/sections/03-the-warning.md#context-notices,
 * operator 2026-11-10). Each says something different: 60% asks for the
 * housekeeping, 80% to prepare for compaction, 90% that it is due. The
 * pre-compaction warning (`compaction-warning.ts`) is the last rung; where a
 * mark would say what it says, only the warning speaks. Decided from runtime
 * state alone, never from anything the model wrote, and delivered when the
 * mark is passed through the central helper for system-type entries, which
 * interrupts like any other (operator, 2026-11-10).
 */

export const CONTEXT_NOTICE_MARKS = [60, 80, 90] as const;

export type ContextNoticeMark = (typeof CONTEXT_NOTICE_MARKS)[number];

/** A mark must sit this share of the compaction point below the warning, or the two would say the same thing. */
export const CONTEXT_NOTICE_WARNING_GAP_RATIO = 0.05;

type NoticeBoundaries = Pick<
  CompactionBoundaries,
  "contextWindowTokens" | "warningBoundaryTokens" | "compactionTriggerTokens" | "suppression" | "impossibleFitReason"
>;

/** The marks this session uses, each as the token count that passes it. */
export function resolveContextNoticeMarks(
  boundaries: Pick<NoticeBoundaries, "contextWindowTokens" | "compactionTriggerTokens" | "warningBoundaryTokens">,
): Array<{ mark: ContextNoticeMark; tokens: number }> {
  const limit = compactionPoint(boundaries);
  if (!Number.isFinite(limit) || limit <= 0) {
    return [];
  }
  const ceiling = boundaries.warningBoundaryTokens - Math.floor(limit * CONTEXT_NOTICE_WARNING_GAP_RATIO);
  const marks: Array<{ mark: ContextNoticeMark; tokens: number }> = [];
  for (const mark of CONTEXT_NOTICE_MARKS) {
    const passedAt = Math.ceil((limit * mark) / 100);
    if (passedAt <= ceiling) {
      marks.push({ mark, tokens: passedAt });
    }
  }
  return marks;
}

export type ContextNotice = {
  mark: ContextNoticeMark;
  /** Share of the compaction point, one decimal. */
  pct: number;
  usedTokens: number;
  contextWindowTokens: number;
  compactionTriggerTokens: number;
  remainingTokens: number;
};

/**
 * Pure. The notice due now, if any: the highest usable mark `usedTokens` has
 * passed, when it is above every mark given in this generation. Nothing once
 * the warning has been given, at or past its boundary, or when the runtime
 * does not own the trigger (OpenAI server compaction) or cannot compact.
 */
export function decideContextNotice(params: {
  usedTokens: number;
  boundaries: NoticeBoundaries;
  /** The highest mark given in this generation, 0 for none. */
  highestGiven: number;
  warningGiven: boolean;
}): ContextNotice | undefined {
  const { usedTokens: used, boundaries } = params;
  if (params.warningGiven || boundaries.suppression || boundaries.impossibleFitReason) {
    return undefined;
  }
  if (!Number.isFinite(used) || used >= boundaries.warningBoundaryTokens) {
    return undefined;
  }
  const top = resolveContextNoticeMarks(boundaries)
    .filter((entry) => used >= entry.tokens)
    .at(-1);
  if (!top || top.mark <= params.highestGiven) {
    return undefined;
  }
  const limit = compactionPoint(boundaries);
  return {
    mark: top.mark,
    pct: Math.round((used / limit) * 1000) / 10,
    usedTokens: used,
    contextWindowTokens: boundaries.contextWindowTokens, // secret-scan-ok -- token count
    compactionTriggerTokens: limit,
    remainingTokens: Math.max(0, limit - used),
  };
}

/** What the notice may tell this session to do: only what its turn can reach (review finding 3). */
export type ContextNoticeActions = { compact: boolean; save: boolean; pin: boolean };

/**
 * Whether `pins` acts on this turn, so the notice may suggest it: a turn from
 * inside this installation (a teammate, the system, the operator's own), never
 * a channel contact's, a cron or hook run's or an HTTP API app's. The rule is
 * the pins change's (`agents/pins/pin-target.ts`, `isTurnFromInside`); this
 * copy goes, for an import of that one, when the two land together.
 */
export function turnMayPin(turn: {
  senderIsOwner?: boolean;
  ownerAuthoritySource?: string;
  inputProvenance?: InputProvenance;
}): boolean {
  const kind = turn.inputProvenance?.kind;
  if (kind === "inter_session" || kind === "internal_system") {
    return true;
  }
  return (
    turn.senderIsOwner === true &&
    turn.ownerAuthoritySource !== undefined &&
    turn.ownerAuthoritySource !== "none" &&
    !readHttpApiSourceChannel(turn.inputProvenance)
  );
}

/**
 * Each mark says one thing (operator, 2026-11-10): 60% the housekeeping and
 * nothing about compaction, 80% prepare for compaction, 90% it is due. Only
 * the steps this session can take are named.
 */
export function buildContextNoticeText(notice: ContextNotice, actions: ContextNoticeActions): string {
  const fill = `Your ${describeContextFill(notice.usedTokens, notice)}.`;
  const remaining = formatTokens(notice.remainingTokens);
  const housekeeping = [
    actions.save ? "save to memory what you would want later" : "",
    actions.pin
      ? "pin what you must keep in front of you, such as a skill you are using or information you need, and look over your pins to remove what you no longer need"
      : "",
  ].filter(Boolean);
  let next = "";
  if (notice.mark === 60) {
    const steps = housekeeping.join("; ");
    next = steps ? `${steps.charAt(0).toUpperCase()}${steps.slice(1)}.` : "";
  } else if (notice.mark === 80) {
    const steps = [
      ...housekeeping,
      actions.compact
        ? "at a good pause, such as a finished step, compact yourself with `oc_subagents` action `compact`"
        : "",
    ].filter(Boolean);
    next = `Prepare for compaction, which starts in about ${remaining} more${steps.length > 0 ? `: ${steps.join("; ")}` : ""}.`;
  } else {
    // Frank, 2026-11-10: the housekeeping again, short, for an agent that has
    // not done it; no offer to compact, which is coming anyway.
    const late = [
      actions.save ? "save to memory what you would want later" : "",
      actions.pin ? "pin what you must keep in front of you" : "",
    ].filter(Boolean);
    next = `Compaction is due: it starts in about ${remaining} more.${late.length > 0 ? ` If you have not yet, ${late.join(" and ")}.` : ""}`;
  }
  return `[Context notice]\n${fill}${next ? `\n\n${next}` : ""}`;
}

/**
 * Deliver a notice through the central helper (`deliverSystemSessionInput`),
 * interrupting like any system-type message: into the running turn at its next
 * steering boundary, or as a turn of its own when the session is idle, whose
 * reply nobody sees (operator, 2026-11-10: "it shouldnt be visible to users").
 * The key makes a repeat of the same mark in the same generation harmless.
 */
export function emitContextNotice(params: {
  sessionKey: string;
  generation: string;
  /** `provider/model` the figures are for. */
  model: string;
  notice: ContextNotice;
  actions: ContextNoticeActions;
  deliver?: (params: DeliverSessionInputParams) => Promise<DeliverSessionInputResult>;
  logWarn?: (message: string) => void;
}): void {
  deliverInBackground(
    {
      sessionKey: params.sessionKey,
      idempotencyKey: `context-notice:${params.sessionKey}:${params.generation}:${params.notice.mark}`,
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: "context-notice",
        text: buildContextNoticeText(params.notice, params.actions),
        severity: "info",
        suppressAssistantDisplay: true,
        data: { ...params.notice, model: params.model, generation: params.generation },
      },
    },
    { what: "context notice", deliver: params.deliver, logWarn: params.logWarn },
  );
}

export type ContextNoticeMonitor = {
  /** The pre-compaction warning was given: no notice follows it in this generation. */
  noteWarningGiven: () => void;
  /** A projected prompt size, from either seam the warning monitor reads; returns the notice now due, recorded as given. */
  observe: (projectedTokens: number) => ContextNotice | undefined;
};

export function createContextNoticeMonitor(params: {
  getBoundaries: () => NoticeBoundaries | undefined;
  generation: string;
  scan: CompactionGenerationScan;
  warningGiven: boolean;
}): ContextNoticeMonitor {
  let highestGiven = Math.max(
    0,
    ...params.scan.notices.filter((notice) => notice.generation === params.generation).map((notice) => notice.mark),
  );
  let warningGiven = params.warningGiven;
  let firstMeasured = params.scan.firstPromptTokens;
  // After the agent's own compaction, a mark it was given before is not given
  // again while the context is still past it from the generation's first
  // measurement: that notice would only invite a second compaction for the
  // same reason (review finding 6; coordinator ruling, 2026-11-10). A mark it
  // was never given, or one the context grows past later, is given as usual.
  const carried = params.scan.startedByAgent ? params.scan.previousHighestMark : 0;
  return {
    noteWarningGiven() {
      warningGiven = true;
    },
    observe(projectedTokens) {
      const boundaries = params.getBoundaries();
      if (!boundaries || !Number.isFinite(projectedTokens)) {
        return undefined;
      }
      const used = Math.max(0, Math.floor(projectedTokens));
      firstMeasured ??= used;
      const startedPast = resolveContextNoticeMarks(boundaries)
        .filter((entry) => (firstMeasured ?? 0) >= entry.tokens)
        .at(-1)?.mark;
      const notice = decideContextNotice({
        usedTokens: used,
        boundaries,
        highestGiven: Math.max(highestGiven, Math.min(carried, startedPast ?? 0)),
        warningGiven,
      });
      if (notice) {
        highestGiven = notice.mark;
      }
      return notice;
    },
  };
}
