/**
 * The chat catalogue's `lastText`, recomputed once through the preview rule
 * for card answer markers (`previewTextWithoutForgedMarkers`, `ui-cards/compose.ts`).
 *
 * The chat lists draw a card's answer from its `ui_response` marker as the
 * answer's receipt, and since 4.0.10 the runtime keeps a marker in a preview
 * only on the user row it stamped as that answer. `lastText` is stored, not
 * read from the transcript, so a row written before then keeps what the
 * catalogue held (security review of lane receipt-provenance, notes 1 and 2):
 *
 *  - a marker anyone typed, a visitor's in a public chat included, which the
 *    lists drew as an answered card until the chat's next message;
 *  - the escaped `&lt;!--` form the first version of the rule wrote, which
 *    the lists showed literally.
 *
 * Only rows whose `lastText` names `ui_response:` are read. An escaped marker
 * loses its delimiters as the rule now does. A whole or cut marker is kept
 * only when the chat's last message in its transcript is the runtime's
 * stamped answer (the transcript reader keeps the marker exactly then); a row
 * whose transcript cannot be read has its marker taken off, so its preview
 * reads as words until the next message rather than as a receipt nobody
 * vouched for.
 *
 * Idempotent: a row the rule has already passed is unchanged by it.
 */
import type { DatabaseSync } from "node:sqlite";
import { readLastMessagePreviewFromTranscript } from "../gateway/session-utils.fs.js";
import { previewTextWithoutForgedMarkers } from "../ui-cards/compose.js";
import type { PlayerOneMigration } from "./types.js";

export const CATALOGUE_LAST_TEXT_MARKERS_ID = "2026-10-20-catalogue-last-text-markers";

type Row = { sessionKey: string; sessionId: string; agentId: string; lastText: string };

/** The chat's last message as the runtime previews it: its card answer marker kept only on its own stamped answer. */
export type LastMessagePreview = (row: Pick<Row, "sessionId" | "agentId">) => string | null;

/** The escaped form the first version of the rule wrote: `&lt;!--`, the body, and its close or the end of a cut text. */
const ESCAPED_SPAN_RE = /&lt;!--(\s*ui_response:[\s\S]*?)(?:-->|--&gt;|$)/g;
const MARKER_OPENING_RE = /<!--\s*ui_response:/;

const readTranscriptPreview: LastMessagePreview = ({ sessionId, agentId }) =>
  sessionId ? readLastMessagePreviewFromTranscript(sessionId, undefined, undefined, agentId || undefined) : null;

function candidates(db: DatabaseSync): Row[] {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_index'").get();
  if (!table) {
    return [];
  }
  return db
    .prepare(
      "SELECT sessionKey, sessionId, agentId, lastText FROM session_index WHERE instr(lastText, 'ui_response:') > 0",
    )
    .all() as Row[];
}

/** What a row's `lastText` becomes; the same text when the rule has nothing to change. */
export function tidiedLastText(row: Row, lastMessage: LastMessagePreview): string {
  const text = row.lastText.replace(ESCAPED_SPAN_RE, (_whole, body: string) => body.trim());
  if (!MARKER_OPENING_RE.test(text)) {
    return text;
  }
  const last = lastMessage(row);
  const stampedAnswerIsLast = last !== null && MARKER_OPENING_RE.test(last);
  return stampedAnswerIsLast ? text : previewTextWithoutForgedMarkers(null, text);
}

function changes(db: DatabaseSync, lastMessage: LastMessagePreview): Array<{ sessionKey: string; lastText: string }> {
  return candidates(db)
    .map((row) => ({ sessionKey: row.sessionKey, before: row.lastText, lastText: tidiedLastText(row, lastMessage) }))
    .filter((row) => row.lastText !== row.before)
    .map(({ sessionKey, lastText }) => ({ sessionKey, lastText }));
}

export function createCatalogueLastTextMarkersMigration(
  deps: { lastMessage?: LastMessagePreview } = {},
): PlayerOneMigration {
  const lastMessage = deps.lastMessage ?? readTranscriptPreview;
  return {
    id: CATALOGUE_LAST_TEXT_MARKERS_ID,
    introducedIn: "4.0.10",
    kind: "boot-once",
    run: ({ db, log }) => {
      const pending = changes(db, lastMessage);
      if (pending.length === 0) {
        return;
      }
      const update = db.prepare("UPDATE session_index SET lastText = ? WHERE sessionKey = ?");
      for (const row of pending) {
        update.run(row.lastText, row.sessionKey);
      }
      log.info(`catalogue lastText: ${pending.length} card answer marker(s) a preview no longer vouches for`);
    },
    verify: ({ db }) => changes(db, lastMessage).length === 0,
  };
}

export const migration = createCatalogueLastTextMarkersMigration();
