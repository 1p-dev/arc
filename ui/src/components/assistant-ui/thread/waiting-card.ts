import { getEntryLocators } from "./message-helpers";

type Row = { readonly role: string; readonly metadata?: { readonly custom?: unknown } };
type Wire = Record<string, unknown>;

const record = (value: unknown): Wire | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Wire) : undefined;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

/**
 * Passive, non-turn, non-failure notices that leave a failed message's card waiting.
 * Mirrors `PASSIVE_NOTICE_TYPES` in `runtime/src/gateway/answer-failed/notices.ts`
 * (pinned by `ui/src/test/no-answer-waiting-card.test.ts`).
 */
export const PASSIVE_NOTICE_TYPES: ReadonlySet<string> = new Set([
  "system-events",
  "agent-turn-context",
  "pinned-files",
  "context-notice",
  "model-fallback",
  "account-failover",
  "usage-notice",
  "mode-change",
  "harness-model",
  "panel-event",
  "card-edit",
  "sidekick-mode-changed",
  "resource-pressure",
]);

/**
 * Failure notices that leave a card waiting only when written by one of the card's own runs.
 * Mirrors `FAILURE_NOTICE_TYPES` in `runtime/src/gateway/answer-failed/notices.ts`
 * (pinned by `ui/src/test/no-answer-waiting-card.test.ts`).
 */
export const FAILURE_NOTICE_TYPES: ReadonlySet<string> = new Set([
  "api-error",
  "rate-limit",
  "usage-limit",
  "overloaded",
  "billing",
  "auth",
  "timeout",
  "context-overflow",
  "transport",
  "run-incomplete",
  "gateway-restart",
]);

/** The runs started for this card: its current press, and earlier presses that sent nothing. */
function runsOf(card: Wire): ReadonlySet<string> {
  const unsent = Array.isArray(card.unsentRuns) ? card.unsentRuns : [];
  const runs = new Set<string>();
  for (const value of [record(card.pressed)?.runId, ...unsent]) {
    const runId = text(value);
    if (runId) runs.add(runId);
  }
  return runs;
}

type Verdict =
  | "leaves"
  | "went-on"
  | { ownRun: string }
  | { entryId: string | null; runs: ReadonlySet<string> };

/**
 * What one entry says about the cards above it: it leaves them waiting, it is such a card itself,
 * it belongs to a run that must match the card's own runs, or the chat went on.
 */
function read(custom: Wire | undefined): Verdict {
  if (custom?.modelChange || custom?.thinkingChange) return "leaves";
  const system = record(custom?.system);
  if (!system || typeof system.type !== "string") return "went-on";
  const data = record(system.data);
  const noAnswer = record(record(data?.modelFailure)?.noAnswer);
  if (noAnswer) {
    return {
      entryId: getEntryLocators({ metadata: { custom } })[0]?.entryId ?? null,
      runs: runsOf(noAnswer),
    };
  }
  const type = system.type === "rider-mode-changed" ? "sidekick-mode-changed" : system.type;
  if (PASSIVE_NOTICE_TYPES.has(type) || (type === "system-notice" && data?.source === "memory-reminder")) {
    return "leaves";
  }
  if (type === "compaction") {
    // A folded compaction episode that completed or claimed a boundary marker means the chat was summarised.
    const episode = record(custom?.compactionEpisode);
    if (episode?.compactionEntryId || episode?.phase === "completed") return "went-on";
  }
  const runId = data?.runId;
  if (typeof runId === "string" && runId.length > 0 && (FAILURE_NOTICE_TYPES.has(type) || type === "compaction")) {
    return { ownRun: runId };
  }
  return "went-on";
}

/**
 * The entry of the no-answer card whose message still waits: nothing was said, answered or summarised below it, no
 * newer such card stands there, and every notice below it is either passive or written by one of the card's own runs.
 * Mirrors the runtime's `chatWentOnAfter` (`gateway/answer-failed/stored-card.ts` and `notices.ts`), which decides
 * again at the press.
 */
export function findWaitingCard(messages: readonly Row[]): string | null {
  const neededRuns = new Set<string>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const { role, metadata } = messages[index]!;
    const custom = record(metadata?.custom);
    // Notices are folded onto the row above them (`foldSystemTimelineEntries`).
    const folded = Array.isArray(custom?.timelineAfter) ? custom.timelineAfter : [];
    const entries = [...(role === "system" ? [custom] : []), ...folded.map((entry) => record(record(entry)?.custom))];
    for (const entry of entries.reverse()) {
      const says = read(entry);
      if (says === "went-on") return null;
      if (says === "leaves") continue;
      if ("ownRun" in says) {
        neededRuns.add(says.ownRun);
        continue;
      }
      for (const runId of neededRuns) {
        if (!says.runs.has(runId)) return null;
      }
      return says.entryId;
    }
    if (role !== "system") return null;
  }
  return null;
}
