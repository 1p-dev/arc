import { formatExactTokens } from "@/lib/exact-tokens";
import type { WholeRange } from "./compaction-limits";
import { modelFamilyName } from "./model-family";
import type {
  CompactionEffective,
  DefaultSource,
  IdleInfo,
  NotApplicableReason,
  SummaryClamp,
  SummarySetting,
  TriggerClamp,
  TriggerSetting,
} from "./compaction-types";

/**
 * The words the tab uses for a setting, what it comes to and why it was moved
 * or does not apply. Pure, so each sentence is tested as written. Consumer
 * words: "the base prompt" is the system prompt and the tools, a "cache" is the
 * provider's saved copy of the conversation.
 */

/** Under the settings, once, since all three percentages are shares of something. */
export const PERCENT_HELP =
  "A percentage of the conversation counts what is above the base prompt (the system prompt and the tools), not the whole window.";

/** "About 191,000": the nearest thousand from 10,000, the nearest hundred from 1,000, exact below. */
export function roughTokens(value: number): string {
  const step = value >= 10_000 ? 1_000 : value >= 1_000 ? 100 : 1;
  return formatExactTokens(Math.round(value / step) * step);
}

const about = (tokens: number) => `about ${roughTokens(tokens)}`;

export function describeTrigger(setting: TriggerSetting): string {
  return setting === "full" ? "When full" : `${setting.percent}%`;
}

export function describeSummary(setting: SummarySetting): string {
  return "tokens" in setting
    ? `${formatExactTokens(setting.tokens)} tokens`
    : `${setting.percent}% of the window`;
}

export function describeIdle(setting: { enabled: boolean; percent: number }): string {
  return setting.enabled ? `On, past ${setting.percent}%` : "Off";
}

/** The default, with a word when it is this instance's own setting and not the product's. */
export function defaultWithSource(text: string, ...sources: Array<DefaultSource | undefined>): string {
  return sources.includes("config") ? `${text}, set for this instance` : text;
}

const onModel = (effective: CompactionEffective) => ` on ${effective.model}`;

/** What the trigger comes to, in tokens, on the chat's current model. */
export function triggerFigure(effective: CompactionEffective, resolved: TriggerSetting): string {
  const where = `${about(effective.trigger.tokens)} of ${formatExactTokens(effective.windowTokens)} tokens${onModel(effective)}`;
  return resolved === "full"
    ? `Compacts only when a request no longer fits, at ${where}.`
    : `Compacts at ${where}.`;
}

/** The base prompt every percentage counts above, and whether the provider has counted it. */
export function baseFigure(effective: CompactionEffective): string {
  return `The base prompt is ${about(effective.baseTokens)} tokens, ${
    effective.baseMeasured ? "as the provider counted it" : "an estimate until this chat has sent a request"
  }.`;
}

export function triggerClampText(clamp: TriggerClamp, effectiveTokens: number): string {
  const was = about(clamp.requestedTokens);
  const now = about(effectiveTokens);
  return clamp.reason === "no_room_to_free"
    ? `Raised from ${was} to ${now} tokens. A compaction has to free something, so it cannot start below the base prompt, the part kept word for word and the summary together.`
    : `Lowered from ${was} to ${now} tokens, the most this model's window holds.`;
}

/** The base prompt alone does not fit this model's window: no setting can fix that. */
export const IMPOSSIBLE_TEXT =
  "The base prompt alone is larger than this model's window, so no compaction can make a request fit. Choose a model with a larger window.";

/** The size the summary is asked to be on the chat's current model. */
export function summaryFigure(effective: CompactionEffective, resolved: SummarySetting): string {
  const tokens = about(effective.summary.tokens); // secret-scan-ok -- token count
  if ("percent" in resolved && !effective.summary.clamp) {
    return `Asks for ${tokens} tokens, ${resolved.percent}% of the ${formatExactTokens(effective.windowTokens)}-token window.`;
  }
  return `Asks for ${tokens} tokens${onModel(effective)}.`;
}

export function summaryClampText(clamp: SummaryClamp, effectiveTokens: number): string {
  const lowered = `Lowered from ${about(clamp.requestedTokens)} to ${about(effectiveTokens)} tokens.`;
  // The summary is less than the limit: the reply also needs room to think before it writes it.
  return clamp.outputLimitTokens === null
    ? `${lowered} The model's reply limit is lower, and the reply also needs room to think before it writes the summary.`
    : `${lowered} This model can write ${about(clamp.outputLimitTokens)} tokens in one reply, and the reply also needs room to think before it writes the summary.`;
}

/** Why the trigger and summary settings do not decide compaction in this chat. */
export function notApplicableText(reason: NotApplicableReason | null): string {
  switch (reason) {
    case "memory_session":
      return "This chat belongs to Player One's memory system, which looks after its own context, so these settings do not apply.";
    case "server_compaction":
      return "The provider compacts this conversation on its own server, so these settings do not apply.";
    case "native_mode":
      return "This chat runs in a mode that manages its own context, so these settings do not apply.";
    default:
      return "These settings do not decide when this chat is compacted.";
  }
}

/** "5 minutes", "1 hour", "90 minutes". */
export function formatDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? "1 hour" : `${hours} hours`;
  }
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

/** Idle compaction is blocked, and cannot be turned on, when the reason is more than the chat's own setting. */
export function idleIsBlocked(idle: IdleInfo): boolean {
  return !idle.applies && idle.why !== "off" && idle.why !== "chat_kind";
}

/**
 * Why idle compaction is not at work, in words; null when the switch already says it (the setting is off).
 *
 * Plain and short, and what a person can do where there is something to do. A reason about the model opens "Not available
 * for this model."; one about the chat opens "Not used here." (or says it is not needed). The meaning of each is the
 * runtime's (`compaction-idle.ts`, `compaction-settings-read.ts`): idle compaction runs just before the model's cache would
 * run out, so it needs a cache whose lifetime is known and at least `minimumCacheLifetimeMs`. A cache whose lifetime is
 * not known is said in one line naming the model's family ("GPT doesn't support it"), with none of that explained.
 */
export function idleReasonText(idle: IdleInfo): string | null {
  if (idle.applies) return null;
  switch (idle.why) {
    case "off":
      return null;
    case "chat_kind":
      // The built-in default is decided from the chat's last turn, so a chat with none yet reads off whatever its kind.
      return idle.hasLastRequest
        ? "Idle compaction is off by default for chats you don't type in yourself, such as helper chats and scheduled tasks. Turn it on if this one will sit unused for a long time."
        : "Idle compaction is off until this chat's first message. After that it is on for chats you use directly, and off for helper chats and scheduled tasks.";
    case "cache_too_short":
      return idle.cacheLifetime.kind === "ms"
        ? `Not available for this model. Its cache lasts about ${formatDuration(idle.cacheLifetime.ms)}, but idle compaction needs at least ${formatDuration(idle.minimumCacheLifetimeMs)}, or it would compact a chat you are still reading.`
        : "Not available for this model. Its cache is too short for idle compaction to save anything.";
    case "cache_unknown":
      // One short line, as Frank worded it ("the option is not available as GPT doesn't support it"): the model's family
      // where there is a familiar name, else "this model". No cache lifetime explained and no other model suggested.
      return `Idle compaction isn't available: ${modelFamilyName(idle.route) ?? "this model"} doesn't support it.`;
    case "cache_none":
      return "Not available for this model. It has no cache, so idle compaction would save nothing.";
    case "server_compaction":
      return "Not needed here. The provider compacts this conversation on its own server.";
    case "memory_session":
      return "Not used here. This chat belongs to Player One's memory system, which looks after its own context.";
    case "native_mode":
      return "Not used here. This chat runs in a mode that looks after its own context.";
    case "history_limited":
      return "Not used here. This chat's channel shows only part of the conversation, so compacting it while idle would hide what you can still see.";
    default:
      return "Idle compaction is not available for this chat right now.";
  }
}

/** How long the route's cache lasts, beside the reason; null when it is not known or the reason already says it. */
export function cacheLifetimeText(idle: IdleInfo): string | null {
  if (idle.cacheLifetime.kind !== "ms" || idle.why === "cache_too_short" || idle.why === "cache_unknown") return null;
  // For these the cache is beside the point.
  if (idle.why === "server_compaction" || idle.why === "memory_session") return null;
  if (idle.why === "native_mode" || idle.why === "history_limited") return null;
  return `This model's cache lasts about ${formatDuration(idle.cacheLifetime.ms)}.`;
}

export function idleFigure(thresholdTokens: number): string {
  return `Compacts a conversation that has passed ${about(thresholdTokens)} tokens.`;
}

/** "14:12" for today, "12 Nov, 09:05" for another day. */
export function formatWhen(at: number | string, now: Date): string {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "";
  const sameDay = date.toDateString() === now.toDateString();
  return new Intl.DateTimeFormat(
    undefined,
    sameDay
      ? { hour: "2-digit", minute: "2-digit" }
      : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" },
  ).format(date);
}

/**
 * The next and last idle check, as the lines the idle setting ends with: "Next check at 14:52." and "Last check
 * 14:12: compacted the chat." Each is left out when the runtime gives none, and the next one when idle is not at work.
 */
export function idleCheckLines(idle: IdleInfo, now: Date): string[] {
  const lines: string[] = [];
  if (idle.applies && idle.nextCheckAt !== null) {
    const when = formatWhen(idle.nextCheckAt, now);
    if (when) lines.push(`Next check at ${when}.`);
  }
  if (idle.lastCheck) {
    const when = formatWhen(idle.lastCheck.at, now);
    const outcome = idle.lastCheck.outcome === "compacted" ? "compacted the chat" : "left the chat alone";
    if (when) lines.push(`Last check ${when}: ${outcome}.`);
  }
  return lines;
}

/** What a number field says when its text is not a whole number in the setting's range. */
export function rangeProblem(range: WholeRange): string {
  return `Enter a whole number from ${formatExactTokens(range.min)} to ${formatExactTokens(range.max)}.`;
}

/** A whole number out of what a person typed, or null. Spaces and thousands commas are allowed. */
export function parseWhole(text: string, range: WholeRange): number | null {
  const cleaned = text.trim().replace(/[,\s]/g, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isSafeInteger(value) && value >= range.min && value <= range.max ? value : null;
}
