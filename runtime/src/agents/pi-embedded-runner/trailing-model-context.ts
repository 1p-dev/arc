import type { Context } from "@earendil-works/pi-ai";
import { buildSystemEntryMessage } from "../../sessions/system-entry.js";

/**
 * Ephemeral model-only content, and the placement rule that keeps it cheap.
 *
 * Anthropic's cache hierarchy is tools -> system -> messages, so anything in the
 * system prompt that changes between turns invalidates every message token
 * behind it. A coordinator's job counters (`[Job "..." status: 2 pending, ...]`)
 * did exactly that: 41 characters at 98.9% of the system prompt rewrote a
 * 730,000-token cache entry, measured at $4.40 a turn on a live tenant.
 *
 * Such content belongs at the END of the message array, where a change costs
 * only the tail. Two properties make that work, and BOTH are required:
 *
 *   - **model-only** -- appended to the Context handed to the provider and
 *     never written back through SessionManager, so a per-turn value cannot
 *     grow the transcript (a persisted per-turn entry would inflate the very
 *     threads this exists to shrink). Same contract as
 *     `prepareInputSystemEntryRetryForModel`: it never enters the
 *     SessionManager copy. Being unpersisted it never reaches the UI either.
 *   - **after the final cache breakpoint** -- see the rule below.
 *
 * ## The placement rule
 *
 * The payload gets four cache breakpoints, and the message-array cache exists
 * ONLY as the prefix ending at the last one. Today that marker goes on the last
 * user-role message (`proxy-stream-wrappers.ts`), which is precisely where
 * ephemeral content lands. Marking ephemeral text caches something that changes
 * next turn: the next request cannot match that entry and falls back to the
 * system breakpoint, losing the whole message cache — the original defect, one
 * layer down, for the same price. Moving text out of the system prompt without
 * moving the marker changes nothing measurable.
 *
 * So the rule is centralised rather than special-cased per caller:
 *
 *   **the final message marker goes on the last STABLE message — the newest
 *   content that will be byte-identical next turn — and every ephemeral
 *   injection is appended after it.**
 *
 * Register ephemeral content here and the rule applies to it automatically.
 * Persisted per-turn content (the `[system] time:` custom messages, team-chat
 * guidance) is NOT ephemeral: it is written to the transcript and is therefore
 * byte-identical next turn, so it is a legitimate marker site.
 *
 * ## Register the BODY, never the framed entry text
 *
 * The wrappers recognise ephemeral content by matching the registered wire text
 * inside the payload's text blocks, because pi-ai rebuilds payload blocks as
 * bare `{type, text}` and text is the only channel that survives. That match
 * has to hold against the text as the PAYLOAD carries it, and the payload text
 * is not what `buildSystemEntryMessage` produced: the per-call sanitiser in
 * `run/attempt.ts` re-runs `finalizeSystemMessagesForModel` on the exact
 * outbound array, which re-labels every typed entry -- `[system] <body>`
 * becomes `[System message]\n\n<body>`, and the first entry of a request also
 * carries the one-time explanation. Registering the framed text therefore never
 * matched, the relocation below silently did nothing, and the final message
 * breakpoint stayed on the ephemeral tail: measured on two tenants on
 * 2026-09-15 as a message cache that was written every step and read never,
 * with cacheRead flat at the system-prompt size for fourteen consecutive calls.
 *
 * So register the BODY. It is a substring of every labelling the adapter
 * applies, present and future.
 */

const EPHEMERAL_MODEL_CONTENT = Symbol("openclaw.ephemeral-model-content");

type ContextWithEphemeralModelContent = Context & {
  [EPHEMERAL_MODEL_CONTENT]?: readonly string[];
};

/**
 * Record the exact wire text of model-only content so payload wrappers can
 * recognise it without relying on message properties surviving serialisation.
 */
export function withEphemeralModelContent(context: Context, wireTexts: readonly string[]): Context {
  const texts = wireTexts.map((text) => text.trim()).filter(Boolean);
  if (texts.length === 0) {
    return context;
  }

  const next = { ...context } as ContextWithEphemeralModelContent;
  Object.defineProperty(next, EPHEMERAL_MODEL_CONTENT, {
    configurable: false,
    // Provider wrappers clone Context with object spread while sanitising
    // messages. Enumerable symbols survive that clone but are still omitted
    // from JSON/provider payload serialisation.
    enumerable: true,
    value: Object.freeze([...(getEphemeralModelContent(context) ?? []), ...texts]),
    writable: false,
  });
  return next;
}

/** The wire texts of this turn's ephemeral content, newest last. */
export function getEphemeralModelContent(context: Context): readonly string[] | undefined {
  return (context as ContextWithEphemeralModelContent)[EPHEMERAL_MODEL_CONTENT];
}

/** True when a message's text carries any of the turn's ephemeral wire texts. */
export function carriesEphemeralModelContent(message: unknown, ephemeralTexts: readonly string[]): boolean {
  const content = (message as { content?: unknown } | null)?.content;
  const texts =
    typeof content === "string"
      ? [content]
      : Array.isArray(content)
        ? content.flatMap((block) => {
            const text = (block as { text?: unknown } | null)?.text;
            return typeof text === "string" ? [text] : [];
          })
        : [];
  return ephemeralTexts.some((ephemeral) => texts.some((text) => text.includes(ephemeral)));
}

/**
 * Append per-turn context to the model-bound message array as a typed hidden
 * system entry, and register it as ephemeral so the cache marker stays off it.
 *
 * Returns the context unchanged when there is nothing to add, so a turn without
 * such context pays nothing and keeps a byte-identical payload.
 */
export function withTrailingModelContext(context: Context, trailingContext: string): Context {
  const trimmed = trailingContext.trim();
  if (!trimmed) {
    return context;
  }

  const entry = buildSystemEntryMessage({
    type: "agent-turn-context",
    text: trimmed,
  });
  const withMessage: Context = {
    ...context,
    messages: [...context.messages, entry],
  };
  // The BODY, not `entry.content`: see "Register the BODY" above.
  return withEphemeralModelContent(withMessage, [trimmed]);
}
