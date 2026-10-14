/**
 * The user entry a card press became, as the runtime wrote it
 * (runtime/src/ui-cards/compose.ts): readable lines (`title: action`, then
 * `key: value`), a blank line, then the marker
 * `<!-- ui_response:<uiId> {"action","round","revision","values","context"?} -->`,
 * the context only when the pressed control had one (which row's button).
 * The doors wiring stamps the same facts as `__playerOne.uiResponse` on the
 * entry. Metadata is read first and the marker is the fallback: the browser's
 * own preview of a press (useChatSync's optimistic row, before the runtime's
 * row lands) has no marker and carries the press as `uiResponse` metadata, so
 * it draws as the same answer from its first frame. The chat draws this entry
 * as a compact answer (UiResponseCard.tsx) and never shows the marker.
 */
import { REOPEN_ACTION } from "./reservedActions";

export const UI_RESPONSE_MARKER_RE = /<!--\s*ui_response:(ui_[a-z2-7]{20})\s+(\{[\s\S]*?\})\s*-->/;

export type UiResponseEntry = {
  uiId: string;
  action: string;
  round: number;
  revision: number;
  values: Record<string, unknown>;
  /** The pressed control's context (which row's button), when it had one. */
  context?: Record<string, unknown>;
  /** The card's title, from the first readable line. */
  title: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const integer = (value: unknown, fallback: number): number => (Number.isInteger(value) ? (value as number) : fallback);

export function parseUiResponseEntry(text: string, custom?: Record<string, unknown> | undefined): UiResponseEntry | null {
  const meta = isRecord(custom?.uiResponse) ? custom!.uiResponse : null;
  const match = UI_RESPONSE_MARKER_RE.exec(text);
  let body: Record<string, unknown> | null = null;
  if (match) {
    try {
      const parsed: unknown = JSON.parse(match[2]);
      body = isRecord(parsed) ? parsed : null;
    } catch {
      body = null;
    }
  }
  if (!meta && !body) return null;
  const uiId = typeof meta?.uiId === "string" ? meta.uiId : match?.[1];
  const action = typeof meta?.action === "string" ? meta.action : body?.action;
  if (!uiId || typeof action !== "string" || !action) return null;
  const values = isRecord(meta?.values) ? meta.values : isRecord(body?.values) ? body.values : {};
  const context = isRecord(meta?.context) ? meta.context : isRecord(body?.context) ? body.context : undefined;
  const readable = (match ? text.slice(0, match.index) : text).trim().split("\n");
  const first = readable[0] ?? "";
  const suffix = `: ${action}`;
  const title = first.endsWith(suffix) ? first.slice(0, -suffix.length) : first;
  return {
    uiId,
    action,
    round: integer(meta?.round, integer(body?.round, 1)),
    revision: integer(meta?.revision, integer(body?.revision, 1)),
    values,
    ...(context ? { context } : {}),
    title,
  };
}

type ThreadRow = { id?: string; role?: string; content?: string | readonly { type?: string; text?: string }[]; metadata?: { custom?: Record<string, unknown> } };

function textOf(row: ThreadRow): string {
  if (typeof row.content === "string") return row.content;
  if (Array.isArray(row.content)) return row.content.filter((p) => p.type === "text" && typeof p.text === "string").map((p) => p.text as string).join("\n");
  return "";
}

/** Whether a later row of the thread superseded this answer: a reopen of the card, or an answer at a higher revision. */
export function supersededInThread(rows: readonly ThreadRow[] | undefined, messageId: string | undefined, entry: Pick<UiResponseEntry, "uiId" | "revision">): boolean {
  if (!rows || !messageId) return false;
  const at = rows.findIndex((row) => row.id === messageId);
  if (at < 0) return false;
  for (const row of rows.slice(at + 1)) {
    if (row.role !== "user") continue;
    const later = parseUiResponseEntry(textOf(row), row.metadata?.custom);
    if (!later || later.uiId !== entry.uiId) continue;
    if (later.action === REOPEN_ACTION || later.revision > entry.revision) return true;
  }
  return false;
}
