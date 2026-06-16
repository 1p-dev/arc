import { resolveUserTimezone } from "../../agents/date-time.js";
import type { OpenClawConfig } from "../../config/types.js";
import { formatZonedTimestamp } from "../../infra/format-time/format-datetime.ts";

/**
 * Cron jobs inject "Current time: ..." into their messages.
 * Skip injection for those.
 */
const CRON_TIME_PATTERN = /Current time: /;

/**
 * Matches a leading `[... YYYY-MM-DD HH:MM ...]` envelope from channel plugins
 * (Discord, Telegram, etc.). Uses the same YYYY-MM-DD HH:MM format as
 * {@link formatZonedTimestamp}, so detection stays in sync with the formatting.
 */
const TIMESTAMP_ENVELOPE_PATTERN = /^\[.*\d{4}-\d{2}-\d{2} \d{2}:\d{2}/;

/**
 * Matches the trailing `<!-- [DOW YYYY-MM-DD HH:MM TZ] -->` comment this
 * function appends, so a message that round-trips back through here is not
 * double-stamped.
 */
const INJECTED_TIMESTAMP_COMMENT_PATTERN =
  /<!-- \[.*\d{4}-\d{2}-\d{2} \d{2}:\d{2}.*\] -->\s*$/;

export interface TimestampInjectionOptions {
  timezone?: string;
  now?: Date;
}

/**
 * Appends a compact timestamp to a message as a trailing HTML comment
 * (`… <!-- [DOW YYYY-MM-DD HH:MM TZ] -->`) if one isn't already present. The
 * timestamp uses the same `YYYY-MM-DD HH:MM TZ` format as channel envelope
 * timestamps ({@link formatZonedTimestamp}), keeping token cost low (~7
 * tokens) and format consistent across all agent contexts.
 *
 * It lives in an HTML comment at the END of the message so it never renders
 * in UI chat surfaces (Markdown drops comment nodes) and never disrupts a
 * leading slash command — the agent still reads it as plain text in the
 * prompt. This replaces the old leading `[DOW …]` prefix, which leaked into
 * the user's own message bubble as visible text.
 *
 * Used by the gateway `agent` and `chat.send` handlers to give TUI, web,
 * spawned subagents, `sessions_send`, and heartbeat wake events date/time
 * awareness — without modifying the system prompt (which is cached).
 *
 * Channel messages (Discord, Telegram, etc.) already have timestamps via
 * envelope formatting and take a separate code path — they never reach
 * these handlers, so there is no double-stamping risk. The detection
 * patterns are a safety net for edge cases.
 *
 * @see https://github.com/moltbot/moltbot/issues/3658
 */
export function injectTimestamp(message: string, opts?: TimestampInjectionOptions): string {
  if (!message.trim()) {
    return message;
  }

  // Already has a channel envelope (leading) or our injected comment (trailing)
  if (
    TIMESTAMP_ENVELOPE_PATTERN.test(message) ||
    INJECTED_TIMESTAMP_COMMENT_PATTERN.test(message)
  ) {
    return message;
  }

  // Already has a cron-injected timestamp
  if (CRON_TIME_PATTERN.test(message)) {
    return message;
  }

  // Slash commands must reach the command parser as a clean line: even a
  // trailing comment can trip "/compact", "/model", etc., so leave commands
  // untouched. Same idea as the envelope/cron skips above.
  if (message.trimStart().startsWith("/")) {
    return message;
  }

  const now = opts?.now ?? new Date();
  const timezone = opts?.timezone ?? "UTC";

  const formatted = formatZonedTimestamp(now, { timeZone: timezone });
  if (!formatted) {
    return message;
  }

  // 3-letter DOW: small models (8B) can't reliably derive day-of-week from
  // a date, and may treat a bare "Wed" as a typo. Costs ~1 token.
  const dow = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short" }).format(
    now,
  );

  // Trailing HTML comment: invisible in UI Markdown surfaces, out of the way
  // of a leading slash command, still plain text the agent reads.
  return `${message} <!-- [${dow} ${formatted}] -->`;
}

/**
 * Build TimestampInjectionOptions from an OpenClawConfig.
 */
export function timestampOptsFromConfig(cfg: OpenClawConfig): TimestampInjectionOptions {
  return {
    timezone: resolveUserTimezone(cfg.agents?.defaults?.userTimezone),
  };
}
