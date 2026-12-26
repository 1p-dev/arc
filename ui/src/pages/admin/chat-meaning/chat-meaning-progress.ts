import type { ChatMeaningStatus } from "@/gateway/chatMeaningApi";
import { formatDurationSpan, formatTimeSince } from "@/lib/duration";

/**
 * What the progress block on Search chats by meaning says, decided from the runtime's status alone
 * (`chatMeaning.status`): the page restates nothing the runtime has not said. While the switch is off there is no
 * block. On, it is one of three:
 *
 * - **embedding**: the back-fill is running; the time left comes from the pace the runtime measured over its last
 *   rounds (`ratePerMinute`), never from the job's cadence, and is left out until there is one;
 * - **up to date**: every chat title and summary holds a vector, with when the last one was stored when the runtime
 *   knows it (it forgets on a restart until the next round stores one);
 * - **paused**: nothing is being embedded, and why: the model it is built on is turned off for Memory search or
 *   ignored, or cannot serve (the runtime's reason, which names the fix), the last round failed (a rate limit, a refused key; it
 *   tries again by itself), or the chat index is not answering, so nothing can be counted.
 */

export type ChatMeaningPause =
  /** The operator turned the bound model off for Memory search, ignored it, or both. */
  | { why: NonNullable<ChatMeaningStatus["modelOff"]> }
  /** The bound model cannot serve: the runtime's reason says why and where to fix it. */
  | { why: "cannot-serve"; reason: string }
  /** The last round failed, in the runtime's words; the next round tries again. */
  | { why: "failed"; problem: string }
  /** No count came back: the chat index is not answering. */
  | { why: "no-index" };

export type ChatMeaningProgress =
  | { kind: "off" }
  | { kind: "embedding"; units: number; embedded: number; ratePerMinute?: number }
  | { kind: "up-to-date"; units: number; embedded: number; lastEmbeddedAt?: number }
  | ({ kind: "paused"; units?: number; embedded?: number } & ChatMeaningPause);

export function chatMeaningProgress(status: ChatMeaningStatus | null): ChatMeaningProgress {
  if (!status?.on || !status.bound) return { kind: "off" };
  const counts =
    status.units !== undefined && status.embedded !== undefined
      ? { units: status.units, embedded: Math.min(status.embedded, status.units) }
      : null;
  if (status.modelOff) return { kind: "paused", why: status.modelOff, ...counts };
  if (!status.serving) {
    return { kind: "paused", why: "cannot-serve", reason: status.reason ?? "", ...counts };
  }
  if (status.problem) {
    return { kind: "paused", why: "failed", problem: status.problem, ...counts };
  }
  if (!counts) return { kind: "paused", why: "no-index" };
  if (counts.embedded >= counts.units) {
    const last = status.lastEmbeddedAt ? Date.parse(status.lastEmbeddedAt) : Number.NaN;
    return { kind: "up-to-date", ...counts, ...(Number.isFinite(last) ? { lastEmbeddedAt: last } : {}) };
  }
  return {
    kind: "embedding",
    ...counts,
    ...(status.ratePerMinute && status.ratePerMinute > 0 ? { ratePerMinute: status.ratePerMinute } : {}),
  };
}

/**
 * Paused with nothing sent, whoever searches: the operator took the bound model out of use. A model that cannot serve
 * here may still serve a chat on another account pool, and a failed round is tried again.
 */
export function nothingIsSent(progress: ChatMeaningProgress): boolean {
  return (
    progress.kind === "paused" &&
    (progress.why === "turned-off" || progress.why === "ignored" || progress.why === "turned-off-and-ignored")
  );
}

/** The share embedded, for the bar: exact. */
export function embeddedPercent(units: number, embedded: number): number {
  return units > 0 ? Math.min(100, (embedded / units) * 100) : 100;
}

/** The share embedded, for the label: 100% only when every one is, and "<1%" rather than 0% once one is. */
export function embeddedPercentLabel(units: number, embedded: number): string {
  if (units <= 0 || embedded >= units) return "100%";
  const whole = Math.floor((embedded / units) * 100);
  return whole === 0 && embedded > 0 ? "<1%" : `${whole}%`;
}

/** The time left at the measured pace, as "2h 8m", or null without a pace. */
export function timeLeft(units: number, embedded: number, ratePerMinute: number | undefined): string | null {
  if (!ratePerMinute || ratePerMinute <= 0) return null;
  const left = Math.max(0, units - embedded);
  return formatDurationSpan((left / ratePerMinute) * 60_000, "countdown") || null;
}

/** When the last chat was embedded, as "3m ago", or "just now" within the minute. */
export function embeddedAgo(lastEmbeddedAt: number, now: number): string {
  return now - lastEmbeddedAt < 60_000 ? "just now" : `${formatTimeSince(lastEmbeddedAt, now) || "0m"} ago`;
}
