/**
 * A person's row that lands inside a running turn but was not sent from this tab: a teammate's message injected
 * into the turn, or one from another tab or channel (T-50c00f0f7f3d, mai 24 Nov 2026 08:49: a team-chat row 4 ms
 * after a reply drew the reply again below it).
 *
 * The split at a delivered interruption knew only this tab's own sends, so such a row never closed the live overlay,
 * and the merge appended the finished reply below it.
 */
import type { RawChatMessage } from "@/lib/message-converter";

type Row = Pick<RawChatMessage, "role" | "content" | "system" | "clientId">;

/**
 * The index in `known` of the last row of `arrived` that is a person's row not sent from this tab (`isOwn` names
 * this tab's sends), provided no assistant row follows it: it is then the transcript's newest boundary. -1 if none.
 * `arrived` must be the same objects that end `known`.
 */
export function findForeignInterruption(
  known: readonly Row[],
  arrived: readonly Row[],
  isOwn: (clientId: string) => boolean,
): number {
  for (let i = arrived.length - 1; i >= 0; i -= 1) {
    const row = arrived[i];
    if (!isPersonRow(row) || (row.clientId && isOwn(row.clientId))) continue;
    const at = known.lastIndexOf(row);
    if (at < 0) return -1;
    for (let j = at + 1; j < known.length; j += 1) {
      if (known[j].role === "assistant") return -1;
    }
    return at;
  }
  return -1;
}

/** A message from a person or another agent, not a tool's result or an entry the runtime wrote. */
export function isPersonRow(row: Row): boolean {
  if (row.role !== "user" || row.system) return false;
  if (!Array.isArray(row.content)) return true;
  return !(row.content.length > 0 && row.content.every((block) => block.type === "tool_result"));
}
