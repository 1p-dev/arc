import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Context } from "@earendil-works/pi-ai";
import { type AgentTurnContextPart, buildSystemEntryMessage } from "../../sessions/system-entry.js";
import { agentTurnContextBody, isAgentTurnContextMessage } from "../system-message-context.js";

/**
 * Ephemeral model-only content, the trailing context, and the placement rule
 * that keeps both cheap.
 *
 * Anthropic's cache hierarchy is tools -> system -> messages, so anything in the
 * system prompt that changes between turns invalidates every message token
 * behind it. A coordinator's job counters (`[Job "..." status: 2 pending, ...]`)
 * did exactly that: 41 characters at 98.9% of the system prompt rewrote a
 * 730,000-token cache entry, measured at $4.40 a turn on a live tenant. Such
 * content belongs at the END of the message array, where a change costs only
 * the tail.
 *
 * ## The trailing context is append-only (#888)
 *
 * Until 2026-09-29 the trailing context was a fresh model-only entry appended
 * to every model call and never persisted, on the premise that "the latest
 * turn is never cached anyway, so it is free to change every turn". That
 * premise is false inside a tool loop: the entry sent on call N sits BEFORE
 * the assistant turn call N produces, and call N+1 dropped it. Claude Opus 5.5,
 * Fable 5.1 and Sonnet 5.5 bind every thinking block to the exact prefix that
 * preceded it, so that removal is an edit before a bound block: a 400 on
 * accounts created since 2026-08-31, and silently lost reasoning elsewhere.
 *
 * Now the context is a transcript entry of type `agent-turn-context`, written
 * only when its text changed:
 *
 *   - **After the turn's own input, before the call it is for.** The run's
 *     steering drain appends it (`run/attach-trailing-model-context.ts`), so
 *     pi's loop carries it in place for every later call and the session
 *     persists it in order, like the reply-time context. On Anthropic it
 *     follows a user turn and precedes the assistant reply, so its rules are
 *     promoted to the system role.
 *   - **Only when the text differs from the newest copy the model can see.**
 *     The text is built once per attempt, so a run normally gets one copy, or
 *     none when nothing changed since the last. Speak back gets a second after
 *     `audio_say` has spoken, without its "call audio_say first" block (#748).
 *   - **In two parts, each a copy of its own** (`AgentTurnContextPart`). What
 *     quotes somebody (tab titles, a share's names, questions, file names) goes
 *     first and in the user role; the runtime's rules go last, so that they
 *     still follow a user turn and precede the assistant reply. Each part is
 *     compared and written on its own, so a tab that opens rewrites no rule.
 *   - **Never edited, never merged, never summarised.** `isAgentTurnContextMessage`
 *     names a copy the same way live and after a reload; the user-turn merge
 *     never joins one to its neighbours; compaction leaves copies out of the
 *     summariser's input and the next call writes the context afresh.
 *
 * ## The placement rule for ephemeral content
 *
 * The payload gets four cache breakpoints, and the message-array cache exists
 * ONLY as the prefix ending at the last one. pi-ai puts that marker on the last
 * user-role message (`proxy-stream-wrappers.ts`), which is exactly where a
 * trailing copy lands on the call that introduces it. So the rule is
 * centralised rather than special-cased per caller:
 *
 *   **the final message marker goes on the last STABLE message, and content
 *   registered as ephemeral is appended after it.**
 *
 * A new copy is registered for the call that introduces it only
 * (`withNewAgentTurnContextMarkedEphemeral`), which keeps the marker exactly
 * where it sat before the copy existed. On every later call the copy is
 * history, followed by the turns after it, and the marker goes where it always
 * goes. Persisted per-turn content (the `[system] time:` messages, team-chat
 * guidance) is never ephemeral.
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

const EPHEMERAL_MODEL_CONTENT = Symbol("player-one.ephemeral-model-content");

type ContextWithEphemeralModelContent = Context & {
  [EPHEMERAL_MODEL_CONTENT]?: readonly string[];
};

/**
 * Record the exact wire text of model-only content so payload wrappers can
 * recognise it without relying on message properties surviving serialisation.
 * Each text is held once, however often a request registers it.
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
    value: Object.freeze([...new Set([...(getEphemeralModelContent(context) ?? []), ...texts])]),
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

/** A new trailing-context copy: the typed hidden entry the run appends and persists. */
export function buildAgentTurnContextEntry(text: string, part: AgentTurnContextPart = "rules"): AgentMessage {
  return buildSystemEntryMessage({ type: "agent-turn-context", text: text.trim(), data: { part } });
}

/** The body of the newest trailing-context copy in `messages`, of one part when it is named, if there is one. */
export function newestAgentTurnContextBody(
  messages: readonly unknown[],
  part?: AgentTurnContextPart,
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const body = agentTurnContextBody(messages[index], part);
    if (body !== undefined) {
      return body;
    }
  }
  return undefined;
}

/**
 * Register the copies a call introduces as ephemeral, so the final message cache
 * marker stays on the stable message before them. A copy is appended only right
 * before the call it is for, so the copies at the END of a request, one per
 * part, are that call's new ones; one followed by anything else counts as
 * history. That holds for a new quoted copy with the runtime's own entry behind
 * it too: it stays where it is, so the marker may sit on it.
 */
export function withNewAgentTurnContextMarkedEphemeral(context: Context): Context {
  const stable = context.messages.findLastIndex((message) => !isAgentTurnContextMessage(message));
  const bodies = context.messages.slice(stable + 1).flatMap((copy) => agentTurnContextBody(copy) ?? []);
  return withEphemeralModelContent(context, bodies);
}

/**
 * The request shape of the call that introduces a copy: the copy appended
 * after `context.messages`, registered as ephemeral. Production reaches it in
 * two steps (the steering drain appends and persists, the stream wrapper
 * registers); this builds it in one, for callers that hold a bare context.
 *
 * Returns the context unchanged when there is nothing to add, so a turn without
 * such context pays nothing and keeps a byte-identical payload.
 */
export function withTrailingModelContext(context: Context, trailingContext: string): Context {
  const trimmed = trailingContext.trim();
  if (!trimmed) {
    return context;
  }
  return withNewAgentTurnContextMarkedEphemeral({
    ...context,
    messages: [...context.messages, buildAgentTurnContextEntry(trimmed)] as Context["messages"],
  });
}
