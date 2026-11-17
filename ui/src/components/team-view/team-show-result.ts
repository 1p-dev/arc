/** The tool whose call draws a team in the chat (runtime `team_list`, `show: "chat"`). */
export const TEAM_LIST_TOOL = "team_list";

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The JSON object a result's text holds: the whole text, or the object that starts a line after a note. */
function objectIn(text: string): Record<string, unknown> | null {
  const starts = [0];
  for (let at = text.indexOf("\n{"); at !== -1; at = text.indexOf("\n{", at + 1)) starts.push(at + 1);
  for (const start of starts) {
    try {
      const parsed = record(JSON.parse(text.slice(start)));
      if (parsed) return parsed;
    } catch {
      // Not the JSON yet: a note, or text that only looks like it.
    }
  }
  return null;
}

function readObject(result: unknown): Record<string, unknown> | null {
  if (Array.isArray(result)) {
    return objectIn(
      result
        .filter((part): part is { type: "text"; text: string } => record(part)?.type === "text" && typeof record(part)?.text === "string")
        .map((part) => part.text)
        .join("\n"),
    );
  }
  return typeof result === "string" ? objectIn(result) : record(result);
}

/**
 * The team a `team_list` call asked the chat to draw: its id when the result says `shown: "chat"` for a team, and
 * nothing for every other `team_list` call (a list, `mine`, a team shown in a tab), for a call still running, which
 * has no result, and for a refusal, which names no team. The chat draws a team only from a result that says so, so a
 * call the runtime refused or could not honour (a channel turn) adds nothing under it.
 */
export function readShownTeamId(result: unknown): string | null {
  const answer = readObject(result);
  if (!answer || answer.shown !== "chat") return null;
  const id = record(answer.team)?.id;
  return typeof id === "string" && id !== "" ? id : null;
}
