import type { TeamChatMessageDescriptor } from "../../sessions/team-chat.js";

/**
 * What a teammate answer says of a headline that does not travel the whole way.
 * A headline is a person's line for a list, so one that cannot be carried is no
 * reason to refuse the message: the sender is told in the answer's `warning`
 * (`tools/teammate-tool.ts` joins it with the others) and the message goes.
 */

/** A send to another instance: this instance's copy of the message keeps it, and nothing crosses. */
export const HEADLINE_STAYS_HERE = "The headline stays on this instance: the other instance does not receive it.";

/** A post: the queued message has no line for one. */
export const POST_KEEPS_NO_HEADLINE = "A post carries no headline, so the one given was not kept.";

/** A coding harness agent's start: its first task is no team-chat message, so it has no record to hold one. */
export const HARNESS_START_KEEPS_NO_HEADLINE =
  "A coding harness agent's first task has no message record to hold a headline, so the one given was not kept. Its title is its line in lists.";

type Answered = { payload: Record<string, unknown>; teamChatMessages?: TeamChatMessageDescriptor[] };

/** What `parseHeadlineField` made of what the caller gave (`journal/headline-field.ts`). */
type GivenHeadline = { headline: string | null; warning: string | null };

/** The `warning` of a post's answer: one given a headline says it was not kept. */
export function postHeadlineWarning(given: GivenHeadline): { warning?: string } {
  const line = given.headline ? POST_KEEPS_NO_HEADLINE : given.warning;
  return line ? { warning: line } : {};
}

/**
 * The answer of a send to another instance, with the headline it was given
 * kept on this instance's own copy of the message (`teamChat.headline`, which
 * the org view reads) and the sender told that it goes no further, after the
 * warning that it was cut when it was. An answer to a call that gave none is
 * returned as it is.
 */
export function keepHeadlineHere(answer: Answered, given: GivenHeadline): Answered {
  const lines = [
    typeof answer.payload.warning === "string" ? answer.payload.warning : null,
    given.warning,
    given.headline ? HEADLINE_STAYS_HERE : null,
  ].filter((line): line is string => line !== null && line !== "");
  // A headline always adds its own line, so no line at all means the call gave none, or a blank one.
  if (lines.length === 0) {
    return answer;
  }
  const headline = given.headline;
  return {
    payload: { ...answer.payload, warning: lines.join(" ") },
    ...(answer.teamChatMessages
      ? {
          teamChatMessages: headline
            ? answer.teamChatMessages.map((message) => ({
                ...message,
                teamChat: { ...message.teamChat, headline },
              }))
            : answer.teamChatMessages,
        }
      : {}),
  };
}
