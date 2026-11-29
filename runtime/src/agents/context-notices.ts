import { createSubsystemLogger } from "../logging/subsystem.js";
import type { SessionPin } from "../sessions/session-pins.js";
import type { CompactionBoundaries } from "./compaction-boundaries.js";
import type { CompactionGenerationScan } from "./compaction-generation.js";
import { readLatestCompletedCompactionMarker } from "./compaction-status.js";
import { compactionPoint, describeContextFill, formatTokens } from "./compaction-warning.js";
import { formatPreCompactionPinsReminder } from "./pins/pre-compaction-pins.js";
import { turnOriginIsOperator } from "./pins/turn-origin-is-operator.js";
import type { PassiveEntryDeps } from "./session-input/passive-entry.js";

/**
 * Context notices: the session is told, as a hidden typed system entry, when
 * its context first passes 60%, 80% and 90% of the point where automatic
 * compaction starts (private-repo/1p/plans/compaction/sections/03-the-warning.md#context-notices,
 * operator 2026-11-10). Each is a jog, not a lesson: the base prompt holds the
 * rules. 60% names the housekeeping, 80% prepare for compaction, 90% it is
 * due. The pre-compaction warning (`compaction-warning.ts`) is the last rung;
 * where a mark would say what it says, only the warning speaks. Decided from
 * runtime state alone, never from anything the model wrote. A notice never
 * starts a turn (`emitContextNotice`).
 */

const log = createSubsystemLogger("context-notices");

export const CONTEXT_NOTICE_MARKS = [60, 80, 90] as const;

export type ContextNoticeMark = (typeof CONTEXT_NOTICE_MARKS)[number];

/** A mark must sit this share of the compaction point below the warning, or the two would say the same thing. */
export const CONTEXT_NOTICE_WARNING_GAP_RATIO = 0.05;

type NoticeBoundaries = Pick<
  CompactionBoundaries,
  | "contextWindowTokens"
  | "contextWindowEstimated"
  | "warningBoundaryTokens"
  | "compactionTriggerTokens"
  | "suppression"
  | "impossibleFitReason"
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
  contextWindowEstimated?: boolean;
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
    ...(boundaries.contextWindowEstimated ? { contextWindowEstimated: true } : {}),
    compactionTriggerTokens: limit,
    remainingTokens: Math.max(0, limit - used),
  };
}

/** What the notice may tell this session to do: only what its turn can reach (review finding 3). */
export type ContextNoticeActions = { compact: boolean; save: boolean; pin: boolean; skill: boolean };

/**
 * Whether `pins` acts on this turn, so the notice may suggest it: the pins
 * rule itself (`agents/pins/turn-origin-is-operator.ts`), on the origin the turn's
 * run holds.
 */
export function turnMayPin(turn: { runId?: string }): boolean {
  return turnOriginIsOperator(turn.runId);
}

/**
 * Each mark says one thing (operator, 2026-11-10): 60% the housekeeping and
 * nothing about compaction, 80% prepare for compaction, 90% it is due. A jog:
 * the things to do are named, never explained. Only the steps this session
 * can take are named. The skill step reads the same for every session: the
 * runtime cannot tell an interactive operator from a background one.
 */
export function buildContextNoticeText(
  notice: ContextNotice,
  actions: ContextNoticeActions,
  triggeredPins?: readonly SessionPin[],
): string {
  const fill = `Your ${describeContextFill(notice.usedTokens, notice)}.`;
  const remaining = formatTokens(notice.remainingTokens);
  const housekeeping = [
    actions.save ? "Save to memory what you would want later." : "",
    actions.pin ? "Pin what you must keep in front of you, and unpin what you no longer need." : "",
    actions.skill
      ? "If you have worked out a process worth keeping, make it a skill: if your operator is here to ask, ask them first; otherwise decide yourself."
      : "",
  ];
  let next: string[];
  if (notice.mark === 60) {
    next = housekeeping;
  } else if (notice.mark === 80) {
    next = [
      `Prepare for compaction, which starts in about ${remaining} more.`,
      ...housekeeping,
      actions.compact ? "At a good pause, compact with `oc_subagents` action `compact`." : "",
    ];
  } else {
    // Frank, 2026-11-10: the housekeeping again, short, for an agent that has
    // not done it; no offer to compact, which is coming anyway.
    const late = [
      actions.save ? "save to memory what you would want later" : "",
      actions.pin ? "pin what you must keep in front of you" : "",
    ].filter(Boolean);
    next = [
      `Compaction is due: it starts in about ${remaining} more.`,
      late.length > 0 ? `If you have not yet, ${late.join(" and ")}.` : "",
    ];
  }
  const body = next.filter(Boolean).join(" ");
  // 60% intentionally does not mention compaction; 80% and 90% carry pre-compaction pin reminders.
  const reminder = notice.mark >= 80 ? formatPreCompactionPinsReminder(triggeredPins) : undefined;
  return `[Context notice]\n${fill}${body ? `\n\n${body}` : ""}${reminder ? `\n\n${reminder}` : ""}`;
}

/**
 * Give a notice to the session without ever starting a turn, through the
 * central non-waking helper (`session-input/passive-entry.ts`; Frank,
 * 2026-11-10: "we have a method for that already, non-waking interrupt"):
 *
 * - The reply that passed the mark is followed by a tool batch: the notice
 *   is steered into the running turn and read before the call the turn makes
 *   anyway. No extra model call.
 * - The reply ended the turn: a steer would make pi call the model again in
 *   the user's visible turn (review R1), so the notice is recorded with no
 *   turn, after the run, and the session's next run, whoever starts it, reads
 *   it. A steer that is refused or lost (the run ended or was stopped) falls
 *   back to the same record. Nothing wakes the session, halted or not.
 *
 * The record is written only while the session is still in the generation
 * the figures were measured in: a compaction in between drops it (review R5).
 */
export function emitContextNotice(params: {
  sessionKey: string;
  /** The transcript the figures were measured on. */
  sessionFile: string;
  generation: string;
  /** The generation's latest completed compaction, or "none". */
  compactionMarker: string;
  /** `provider/model` the figures are for. */
  model: string;
  notice: ContextNotice;
  actions: ContextNoticeActions;
  /** Pre-compaction pins due for reminder on 80%/90% notices. */
  triggeredPins?: readonly SessionPin[];
  /** A tool batch and another model call follow the reply that passed the mark. */
  callFollows: boolean;
  deps?: PassiveEntryDeps & { readMarker?: (transcriptPath: string) => string };
  logWarn?: (message: string) => void;
}): void {
  const logWarn = params.logWarn ?? ((message: string) => log.warn(message));
  const readMarker =
    params.deps?.readMarker ?? ((transcriptPath: string) => readLatestCompletedCompactionMarker({ transcriptPath }));
  const triggeredPins = params.notice.mark >= 80 ? params.triggeredPins : undefined;
  const deliver = (passive: PassiveDelivery) => {
    const append = params.deps?.append ?? passive.appendSystemEntryInSessionLane;
    const steer = params.callFollows ? params.deps?.steer : () => false;
    return passive.deliverPassiveSystemEntry(
      {
        sessionKey: params.sessionKey,
        idempotencyKey: `context-notice:${params.sessionKey}:${params.generation}:${params.notice.mark}`,
        type: "context-notice",
        text: buildContextNoticeText(params.notice, params.actions, triggeredPins),
        severity: "info",
        data: {
          ...params.notice,
          model: params.model,
          generation: params.generation,
          ...(triggeredPins && triggeredPins.length > 0 ? { triggeredPins: triggeredPins.map((pin) => pin.id) } : {}),
        },
      },
      {
        ...(steer ? { steer } : {}),
        ...(params.deps?.resolveSessionId ? { resolveSessionId: params.deps.resolveSessionId } : {}),
        append: (entry) =>
          append(entry, {
            beforeTranscriptWrite: () => {
              if (readMarker(params.sessionFile) !== params.compactionMarker) {
                throw new Error("context notice superseded by a compaction");
              }
            },
          }),
      },
    );
  };
  // Synchronous once loaded: the steer must reach pi's queue before the tool
  // batch ends, or it would be read after the next call instead.
  void (passiveDelivery ? deliver(passiveDelivery) : warmContextNoticeDelivery().then(deliver)).catch(
    (error: unknown) => {
      logWarn(`context notice delivery failed: ${error instanceof Error ? error.message : String(error)}`);
    },
  );
}

type PassiveDelivery = typeof import("./session-input/passive-entry.runtime.js");
let passiveDelivery: PassiveDelivery | undefined;

/** Load the passive helper ahead of the first notice; a run calls this when it starts measuring. */
export async function warmContextNoticeDelivery(): Promise<PassiveDelivery> {
  passiveDelivery ??= await import("./session-input/passive-entry.runtime.js");
  return passiveDelivery;
}

export type ContextNoticeMonitor = {
  /** The pre-compaction warning was given: no notice follows it in this generation. */
  noteWarningGiven: () => void;
  /** The provider's prompt size for a call, at its reply's end; returns the notice now due, recorded as given. */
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
