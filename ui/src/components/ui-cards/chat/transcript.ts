/**
 * Reading the chat's rows for a card. The durable answer row the runtime
 * writes carries the marker `<!-- ui_response:<uiId> {...} -->` in its text and
 * `__openclaw.uiResponse` in its metadata (BUILD.md S5). The thread's messages
 * keep the text; the marker is a protocol string, so a row that names the card
 * is found without reading anyone's words.
 */
import { parseUiResponseEntry } from "./uiResponseEntry";

export const UI_RESPONSE_MARKER = "<!-- ui_response:";

type ThreadPart = { type?: string; text?: string };
export type ThreadRow = {
  role?: string;
  content?: string | readonly ThreadPart[];
  metadata?: { custom?: { uiResponse?: { uiId?: unknown; action?: unknown } } };
};

function textOf(row: ThreadRow): string {
  if (typeof row.content === "string") return row.content;
  if (Array.isArray(row.content)) {
    return (row.content as readonly ThreadPart[])
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string)
      .join("\n");
  }
  return "";
}

/** Whether a user row is about this card: by its metadata when the converter carries it, else by the marker. */
export function rowMentionsCard(row: ThreadRow, uiId: string): boolean {
  if (row.role !== "user") return false;
  if (row.metadata?.custom?.uiResponse?.uiId === uiId) return true;
  return textOf(row).includes(`${UI_RESPONSE_MARKER}${uiId} `) || textOf(row).includes(`${UI_RESPONSE_MARKER}${uiId}\n`);
}

/** How many rows answer, reopen or dismiss this card: when it grows, the card's record has moved. */
export function countCardRows(rows: readonly ThreadRow[] | undefined, uiId: string | null): number {
  if (!uiId || !rows) return 0;
  let count = 0;
  for (const row of rows) if (rowMentionsCard(row, uiId)) count += 1;
  return count;
}

/**
 * The action of the latest row that answered this card (a reopen is not an
 * answer), or null when no row in the thread says: the button that answered
 * shows Done while the card is locked.
 */
export function lastCardAction(rows: readonly ThreadRow[] | undefined, uiId: string | null): string | null {
  if (!uiId || !rows) return null;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (!rowMentionsCard(row, uiId)) continue;
    const entry = parseUiResponseEntry(textOf(row), row.metadata?.custom as Record<string, unknown> | undefined);
    if (entry && entry.uiId === uiId && entry.action !== "reopen") return entry.action;
  }
  return null;
}
