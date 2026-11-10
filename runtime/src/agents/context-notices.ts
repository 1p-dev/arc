import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { buildSystemEntryMessage, normalizeSystemEntryMeta } from "../sessions/system-entry.js";
import type { CompactionBoundaries } from "./compaction-boundaries.js";
import { readCompletedCompactionOperationId } from "./compaction-status.js";
import { readAssistantPromptObservation } from "./compaction-warning.js";

/**
 * Context notices: the session is told, as a hidden typed system entry, when
 * its context first passes 60%, 80% and 90% of its model's window, with the
 * figures, so it can save what matters and compact at a good place
 * (private-repo/1p/plans/compaction/sections/03-the-warning.md#context-notices,
 * operator 2026-11-10). They sit below the pre-compaction warning on one ladder:
 * the warning (`compaction-warning.ts`) is the last rung, and where a mark
 * would say what the warning says, only the warning speaks.
 *
 * Decided purely here from state the runtime holds (the projected prompt size
 * the warning monitor already computes, the boundaries, what this generation
 * has been given), never from anything the model wrote. Delivered by
 * `run/attach-context-notices.ts` right before a model call the turn makes
 * anyway, so a notice never starts a turn or adds a call.
 */

export const CONTEXT_NOTICE_MARKS = [60, 80, 90] as const;

export type ContextNoticeMark = (typeof CONTEXT_NOTICE_MARKS)[number];

/**
 * A mark must sit at least this share of the window below the warning boundary,
 * or the two would land a call or two apart saying the same thing; the warning
 * then speaks alone. On a 200k window every mark is used; on 32k only 60%.
 */
export const CONTEXT_NOTICE_WARNING_GAP_RATIO = 0.05;

export type ContextNotice = {
  mark: ContextNoticeMark;
  /** Share of the window, one decimal. */
  pct: number;
  usedTokens: number;
  contextWindowTokens: number;
  compactionTriggerTokens: number;
  remainingTokens: number;
};

type NoticeBoundaries = Pick<
  CompactionBoundaries,
  "contextWindowTokens" | "warningBoundaryTokens" | "compactionTriggerTokens" | "suppression" | "impossibleFitReason"
>;

/** The marks this window uses, each as the token count that passes it. */
export function resolveContextNoticeMarks(
  boundaries: Pick<NoticeBoundaries, "contextWindowTokens" | "warningBoundaryTokens">,
): Array<{ mark: ContextNoticeMark; tokens: number }> {
  const window = boundaries.contextWindowTokens;
  if (!Number.isFinite(window) || window <= 0) {
    return [];
  }
  const ceiling = boundaries.warningBoundaryTokens - Math.floor(window * CONTEXT_NOTICE_WARNING_GAP_RATIO);
  const marks: Array<{ mark: ContextNoticeMark; tokens: number }> = [];
  for (const mark of CONTEXT_NOTICE_MARKS) {
    const passedAt = Math.ceil((window * mark) / 100);
    if (passedAt <= ceiling) {
      marks.push({ mark, tokens: passedAt });
    }
  }
  return marks;
}

/**
 * Pure. The notice due now, if any: the highest usable mark the projection has
 * passed, when it is above every mark given in this generation. Nothing once
 * the warning has been given, at or past its boundary, or when the runtime
 * does not own the trigger (OpenAI server compaction) or cannot compact.
 */
export function decideContextNotice(params: {
  projectedTokens: number | undefined;
  boundaries: NoticeBoundaries | undefined;
  /** The highest mark given in this generation, 0 for none. */
  highestGiven: number;
  warningGiven: boolean;
}): ContextNotice | undefined {
  const { projectedTokens: used, boundaries } = params;
  if (used === undefined || !Number.isFinite(used) || !boundaries) {
    return undefined;
  }
  if (params.warningGiven || boundaries.suppression || boundaries.impossibleFitReason) {
    return undefined;
  }
  if (used >= boundaries.warningBoundaryTokens) {
    return undefined;
  }
  const passed = resolveContextNoticeMarks(boundaries).filter((entry) => used >= entry.tokens);
  const top = passed.at(-1);
  if (!top || top.mark <= params.highestGiven) {
    return undefined;
  }
  const window = boundaries.contextWindowTokens;
  return {
    mark: top.mark,
    pct: Math.round((used / window) * 1000) / 10,
    usedTokens: used,
    contextWindowTokens: window,
    compactionTriggerTokens: boundaries.compactionTriggerTokens, // secret-scan-ok -- token count
    remainingTokens: Math.max(0, boundaries.compactionTriggerTokens - used),
  };
}

const formatTokens = (value: number): string => Math.round(value).toLocaleString("en-US");

/** Whole, rounded down, never below the mark: "61%", not "60.7%". */
export function contextNoticePercent(notice: Pick<ContextNotice, "mark" | "pct">): number {
  return Math.max(notice.mark, Math.floor(notice.pct));
}

export function buildContextNoticeText(notice: ContextNotice): string {
  return `[Context notice]
Your context is ${contextNoticePercent(notice)}% full: about ${formatTokens(notice.usedTokens)} of ${formatTokens(notice.contextWindowTokens)} tokens. Automatic compaction starts in about ${formatTokens(notice.remainingTokens)} more.

When you reach a good place to pause (a finished step, a gap, a long wait), you can compact now with \`oc_subagents\` action \`compact\`. Before that, save whatever must outlive the summary to memory or a file, and pin a short note of where you are and what comes next if you need one. Your pins, persistent skills and loaded tools come back after a compaction.

This needs no reply. Do not start or repeat work because of it, and do not mention it to the user.`;
}

export function buildContextNoticeEntry(
  notice: ContextNotice,
  params: { generation: string; model: string; now?: number },
): AgentMessage {
  return buildSystemEntryMessage({
    type: "context-notice",
    text: buildContextNoticeText(notice),
    data: { ...notice, model: params.model, generation: params.generation },
    ...(params.now !== undefined ? { now: params.now } : {}),
  });
}

export type ContextNoticeHistory = {
  /** The highest mark given in this generation, 0 for none. */
  highestGiven: number;
  /** The provider's prompt count of the newest reply in this generation on this model. */
  lastPromptTokens?: number;
};

/**
 * What this generation has been given and how full it was last measured, read
 * newest first from the session's entries back to the latest completed
 * compaction, where the generation starts. A reply kept in the compaction's
 * retained trail is older than that and measured the context before it, so it
 * never seeds a new generation with a pre-compaction size.
 */
export function readContextNoticeHistory(params: {
  entries: readonly unknown[];
  generation: string;
  /** `provider/model`, as the generation names it. */
  model: string;
}): ContextNoticeHistory {
  let highestGiven = 0;
  let lastPromptTokens: number | undefined;
  for (let index = params.entries.length - 1; index >= 0; index--) {
    const entry = params.entries[index] as { type?: unknown; message?: unknown } | undefined;
    if (entry?.type !== "message") {
      continue;
    }
    if (readCompletedCompactionOperationId(entry.message)) {
      break;
    }
    if (lastPromptTokens === undefined) {
      const reply = readAssistantPromptObservation(entry.message);
      if (reply?.model === params.model && reply.promptTokens !== undefined) {
        lastPromptTokens = reply.promptTokens; // secret-scan-ok -- token count
      }
    }
    const meta = normalizeSystemEntryMeta(
      (entry.message as { playerOneSystem?: unknown } | undefined)?.playerOneSystem,
    );
    if (meta?.type === "context-notice" && meta.data?.generation === params.generation) {
      const mark = meta.data.mark;
      if (typeof mark === "number" && Number.isFinite(mark)) {
        highestGiven = Math.max(highestGiven, mark);
      }
    }
  }
  return { highestGiven, ...(lastPromptTokens !== undefined ? { lastPromptTokens } : {}) };
}

export type ContextNoticeMonitor = {
  /** The projected prompt size, from either seam the warning monitor reads. */
  observe: (projectedTokens: number) => void;
  /** The pre-compaction warning was given: no notice follows it in this generation. */
  noteWarningGiven: () => void;
  /** The notice due now, recorded as given. */
  take: () => ContextNotice | undefined;
};

export function createContextNoticeMonitor(params: {
  getBoundaries: () => NoticeBoundaries | undefined;
  history: ContextNoticeHistory;
  warningGiven: boolean;
}): ContextNoticeMonitor {
  let highestGiven = params.history.highestGiven;
  let warningGiven = params.warningGiven;
  let projectedTokens = params.history.lastPromptTokens; // secret-scan-ok -- token count
  return {
    observe(value) {
      if (Number.isFinite(value)) {
        projectedTokens = Math.max(0, Math.floor(value));
      }
    },
    noteWarningGiven() {
      warningGiven = true;
    },
    take() {
      const notice = decideContextNotice({
        projectedTokens,
        boundaries: params.getBoundaries(),
        highestGiven,
        warningGiven,
      });
      if (notice) {
        highestGiven = notice.mark;
      }
      return notice;
    },
  };
}
