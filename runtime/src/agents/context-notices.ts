import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens } from "@earendil-works/pi-coding-agent/core/compaction/compaction";
import { type InputProvenance, readHttpApiSourceChannel } from "../sessions/input-provenance.js";
import { buildSystemEntryMessage } from "../sessions/system-entry.js";
import type { CompactionBoundaries } from "./compaction-boundaries.js";
import { type CompactionGenerationScan, readAssistantPromptObservation } from "./compaction-generation.js";

/**
 * Context notices: the session is told, as a hidden typed system entry, when
 * its context first passes 60%, 80% and 90% of the point where automatic
 * compaction starts, with the figures and what it can do about it
 * (private-repo/1p/plans/compaction/sections/03-the-warning.md#context-notices,
 * operator 2026-11-10). The pre-compaction warning (`compaction-warning.ts`) is
 * the last rung of the same ladder; where a mark would say what it says, only
 * the warning speaks. Decided from runtime state alone, never from anything
 * the model wrote; placed before a model call the turn makes anyway
 * (`run/append-before-call.ts`), so a notice never starts a turn or adds a call.
 */

export const CONTEXT_NOTICE_MARKS = [60, 80, 90] as const;

export type ContextNoticeMark = (typeof CONTEXT_NOTICE_MARKS)[number];

/** A mark must sit this share of the compaction point below the warning, or the two would say the same thing. */
export const CONTEXT_NOTICE_WARNING_GAP_RATIO = 0.05;

type NoticeBoundaries = Pick<
  CompactionBoundaries,
  "contextWindowTokens" | "warningBoundaryTokens" | "compactionTriggerTokens" | "suppression" | "impossibleFitReason"
>;

type FillBoundaries = Pick<CompactionBoundaries, "contextWindowTokens" | "compactionTriggerTokens">;

/**
 * Where automatic compaction starts: the model's window, unless an early
 * trigger or an agent's context cap sets it lower. The marks and the
 * percentage are of this, so a capped session still has a ladder (review
 * finding 8); on a default session it is the window `oc_context_usage` uses.
 */
function compactionPoint(boundaries: FillBoundaries): number {
  const trigger = boundaries.compactionTriggerTokens;
  return trigger > 0 ? Math.min(trigger, boundaries.contextWindowTokens) : boundaries.contextWindowTokens;
}

export const formatTokens = (value: number): string => Math.round(value).toLocaleString("en-US");

/** "context is 61% full, about 122,400 of 200,000 tokens": the figure every rung shows. */
export function describeContextFill(usedTokens: number, boundaries: FillBoundaries): string {
  const limit = compactionPoint(boundaries);
  const pct = limit > 0 ? Math.min(100, Math.floor((usedTokens * 100) / limit)) : 100;
  const lower =
    limit < boundaries.contextWindowTokens
      ? `, the point set for automatic compaction (the model's window is ${formatTokens(boundaries.contextWindowTokens)})`
      : "";
  return `context is ${pct}% full, about ${formatTokens(usedTokens)} of ${formatTokens(limit)} tokens${lower}`;
}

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

/**
 * The context's size when a notice is delivered, not when its mark was
 * passed (operator, 2026-11-10: a notice that waits for a manager's next
 * message must not report the size from hours before): the provider's own
 * count for the newest reply on this model, plus an estimate of everything
 * after it, the reply included. Undefined until this generation has such a
 * reply: one kept from before the latest compaction measured another context.
 */
export function measureContextNow(messages: readonly AgentMessage[], model: string): number | undefined {
  let compactedAt: number | undefined;
  for (const message of messages) {
    const at = (message as { timestamp?: unknown }).timestamp;
    if ((message as { role?: unknown }).role === "compactionSummary" && typeof at === "number") {
      compactedAt = Math.max(compactedAt ?? at, at);
    }
  }
  for (let index = messages.length - 1; index >= 0; index--) {
    const reply = readAssistantPromptObservation(messages[index]);
    if (reply?.model !== model || reply.promptTokens === undefined) {
      continue;
    }
    const at = (messages[index] as { timestamp?: unknown }).timestamp;
    if (compactedAt !== undefined && !(typeof at === "number" && at > compactedAt)) {
      return undefined;
    }
    const after = messages.slice(index).reduce((sum, message) => sum + Math.max(0, estimateTokens(message)), 0);
    return reply.promptTokens + after;
  }
  return undefined;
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

export function buildContextNoticeText(notice: ContextNotice, actions: ContextNoticeActions): string {
  const what = [
    "Compaction replaces your older turns with a summary.",
    actions.compact
      ? "Compacting yourself at a good place, such as a finished step or the end of a turn before a long wait, puts that cut where you choose rather than wherever the context runs out: call `oc_subagents` with action `compact`."
      : "",
    actions.save ? "Before it happens, save to memory or a file whatever the summary must not lose." : "",
    actions.pin
      ? "A short note of where you are and what comes next can be pinned with `pins`, as a file or a short text: pins are given again in full after every compaction."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `[Context notice]
Your ${describeContextFill(notice.usedTokens, notice)}. Automatic compaction starts in about ${formatTokens(notice.remainingTokens)} more.

${what}

This needs no reply and is not work: carry on with what you were doing, and leave it out of what you tell the user, since it is routine.`;
}

export function buildContextNoticeEntry(
  notice: ContextNotice,
  params: { generation: string; model: string; actions: ContextNoticeActions },
): AgentMessage {
  return buildSystemEntryMessage({
    type: "context-notice",
    text: buildContextNoticeText(notice, params.actions),
    data: { ...notice, model: params.model, generation: params.generation },
  });
}

export type ContextNoticeMonitor = {
  /** The pre-compaction warning was given: no notice follows it in this generation. */
  noteWarningGiven: () => void;
  /** The notice due now, measured from the messages in view, recorded as given. */
  take: (messages: readonly AgentMessage[]) => ContextNotice | undefined;
};

export function createContextNoticeMonitor(params: {
  getBoundaries: () => NoticeBoundaries | undefined;
  /** `provider/model` the attempt runs on. */
  model: string;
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
    take(messages) {
      const boundaries = params.getBoundaries();
      const used = measureContextNow(messages, params.model);
      if (!boundaries || used === undefined) {
        return undefined;
      }
      firstMeasured ??= used;
      const startedPast = resolveContextNoticeMarks(boundaries)
        .filter((entry) => (firstMeasured ?? 0) >= entry.tokens)
        .at(-1)?.mark;
      const floor = Math.min(carried, startedPast ?? 0);
      const notice = decideContextNotice({
        usedTokens: used,
        boundaries,
        highestGiven: Math.max(highestGiven, floor),
        warningGiven,
      });
      if (notice) {
        highestGiven = notice.mark;
      }
      return notice;
    },
  };
}
