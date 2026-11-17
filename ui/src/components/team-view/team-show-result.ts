/** The tool whose call draws a team in the chat (runtime `team_list`, `show: "chat"`). */
export const TEAM_LIST_TOOL = "team_list";

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Where the JSON object in a result's text may start: the whole text, or a line after a note. */
function objectStarts(text: string): number[] {
  const starts = [0];
  for (let at = text.indexOf("\n{"); at !== -1; at = text.indexOf("\n{", at + 1)) starts.push(at + 1);
  return starts;
}

/** The JSON object a result's text holds: the whole text, or the object that starts a line after a note. */
function objectIn(text: string): Record<string, unknown> | null {
  for (const start of objectStarts(text)) {
    try {
      const parsed = record(JSON.parse(text.slice(start)));
      if (parsed) return parsed;
    } catch {
      // Not the JSON yet: a note, or text that only looks like it.
    }
  }
  return null;
}

/** A result's text: the string itself, or its text blocks joined with a newline. */
function textOf(result: unknown): string | null {
  if (typeof result === "string") return result;
  if (!Array.isArray(result)) return null;
  return result
    .filter((part): part is { type: "text"; text: string } => record(part)?.type === "text" && typeof record(part)?.text === "string")
    .map((part) => part.text)
    .join("\n");
}

/**
 * The runtime leads a shown team's answer with `shown` and then the team, its id first (`team-list.ts`), so a result
 * cut short of its end, as history cuts a text past 100,000 characters, still opens with what the chat reads.
 */
const SHOWN_TEAM_HEAD = /^\{\s*"shown"\s*:\s*"chat"\s*,\s*"team"\s*:\s*\{\s*"id"\s*:\s*"([^"\\]+)"/;

/** The shown team's id at the head of a result that no longer parses whole. */
function shownTeamIdInHead(text: string): string | null {
  for (const start of objectStarts(text)) {
    const id = SHOWN_TEAM_HEAD.exec(text.slice(start))?.[1];
    if (id) return id;
  }
  return null;
}

/**
 * The team a `team_list` call asked the chat to draw: its id when the result says `shown: "chat"` for a team, and
 * nothing for every other `team_list` call (a list, `mine`, a team shown in a tab), for a call still running, which
 * has no result, and for a refusal, which names no team. The chat draws a team only from a result that says so, so a
 * call the runtime refused or could not honour (a channel turn) adds nothing under it. A result cut short is read by
 * its head, so the team still draws after a reload.
 */
export function readShownTeamId(result: unknown): string | null {
  const text = textOf(result);
  const answer = text === null ? record(result) : objectIn(text);
  if (!answer) return text === null ? null : shownTeamIdInHead(text);
  if (answer.shown !== "chat") return null;
  const id = record(answer.team)?.id;
  return typeof id === "string" && id !== "" ? id : null;
}
