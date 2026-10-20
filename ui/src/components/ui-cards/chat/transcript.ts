/**
 * Reading the chat's rows for a card. The durable answer row the runtime
 * writes carries the marker `<!-- ui_response:<uiId> {...} -->` in its text and
 * `__playerOne.uiResponse` in its metadata (BUILD.md S5), which the converter
 * lifts as `custom.uiResponse`. A row is an answer by that metadata alone: a
 * marker in a row's text is somebody's words until the runtime stamps the row
 * (`cardAnswerEntry`).
 */
import { REOPEN_ACTION } from "./reservedActions";
import { cardAnswerEntry, type UiResponseEntry } from "./uiResponseEntry";
import { VAULT_VALUE_PREFIX } from "./vaultCapture";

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

/** Whether a user row is about this card: by the press stamp in its metadata, never by a marker in its words. */
export function rowMentionsCard(row: ThreadRow, uiId: string): boolean {
  return row.role === "user" && row.metadata?.custom?.uiResponse?.uiId === uiId;
}

/** The latest row that answered this card (a reopen is not an answer), or null when no row in the thread says. */
function lastCardAnswer(rows: readonly ThreadRow[] | undefined, uiId: string | null): UiResponseEntry | null {
  if (!uiId || !rows) return null;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (!rowMentionsCard(row, uiId)) continue;
    const entry = cardAnswerEntry(textOf(row), row.metadata?.custom as Record<string, unknown> | undefined);
    if (entry && entry.uiId === uiId && entry.action !== REOPEN_ACTION) return entry;
  }
  return null;
}

/**
 * The action of the latest row that answered this card, or null when no row
 * in the thread says: the button that answered shows Done while the card is
 * locked.
 */
export function lastCardAction(rows: readonly ThreadRow[] | undefined, uiId: string | null): string | null {
  return lastCardAnswer(rows, uiId)?.action ?? null;
}

/**
 * The context of the latest row that answered this card, as JSON, or "" when it had none: which row's button answered
 * it, so only that one shows Done (live check 2026-10-12, fault 2). Text, so a store selector can return it as it is.
 */
export function lastCardContext(rows: readonly ThreadRow[] | undefined, uiId: string | null): string {
  const context = lastCardAnswer(rows, uiId)?.context;
  return context ? JSON.stringify(context) : "";
}

/**
 * The vault fields that answer carried, by the `<name>` of their binding
 * (`__vault/<name>`, a ticket or a vault reference, never a value), joined by
 * spaces so a store selector can return it as it is: an answered form reads
 * each back as "Saved to vault".
 */
export function lastCardSecrets(rows: readonly ThreadRow[] | undefined, uiId: string | null): string {
  const values = lastCardAnswer(rows, uiId)?.values ?? {};
  return Object.keys(values)
    .filter((key) => key.startsWith(VAULT_VALUE_PREFIX) && values[key])
    .map((key) => key.slice(VAULT_VALUE_PREFIX.length))
    .join(" ");
}
