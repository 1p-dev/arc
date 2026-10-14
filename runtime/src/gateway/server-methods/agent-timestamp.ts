import { resolveUserTimezone } from "../../agents/date-time.js";
import type { PlayerOneConfig } from "../../config/types.js";

export interface TimestampInjectionOptions {
  timezone?: string;
  now?: Date;
}

/**
 * Timestamp injection was REMOVED (2026-06-16, operator decision).
 *
 * This used to stamp the current date/time into every agent-facing user
 * message — first as a leading `[DOW YYYY-MM-DD HH:MM TZ]` prefix, later as a
 * trailing `<!-- [DOW …] -->` HTML comment. Both forms polluted the message
 * text the UI renders:
 *   - the leading form showed a timestamp on every chat bubble, and
 *   - the trailing comment broke the chat widget/card parsers — anchored
 *     matchers (e.g. `HEARTBEAT_OK`, the error-bubble `_Model:_` footer) stopped
 *     matching and content-extraction helpers leaked the raw `<!-- … -->` into
 *     card bodies, so widgets fell through to raw text.
 *
 * The lesson: do not put the clock in the message text at all. Agents still get
 * the current time by other means — the system prompt carries the time zone and
 * tells the agent to call `session_status` for the date/time/day-of-week,
 * cron/heartbeat prompts inject their own `Current time:` line, and inbound
 * channel messages keep their envelope timestamp. See issue 3658 and
 * engram/inbox/2026-06-15-agent-timestamp-injection-trailing-html-comment.md.
 *
 * Kept as a pass-through (rather than deleting the two call sites in chat.ts and
 * agent.ts) so the removal is a single, low-risk change; the call sites and the
 * display strippers can be tidied up separately. The display strippers
 * (strip-inbound-meta.ts, message-converter.ts cleanUserDisplayText) are
 * deliberately RETAINED so messages persisted while injection was live still
 * render cleanly.
 */
export function injectTimestamp(message: string, _opts?: TimestampInjectionOptions): string {
  return message;
}

/**
 * Build TimestampInjectionOptions from an PlayerOneConfig. Retained so the
 * existing call sites compile unchanged; `injectTimestamp` now ignores the opts.
 */
export function timestampOptsFromConfig(cfg: PlayerOneConfig): TimestampInjectionOptions {
  return {
    timezone: resolveUserTimezone(cfg.agents?.defaults?.userTimezone),
  };
}
