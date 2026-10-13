/**
 * The React keys of the thread's rows, by message identity.
 *
 * assistant-ui's `ThreadPrimitive.Messages` keys its rows by POSITION
 * (`@assistant-ui/core` `ThreadMessages.tsx`, `key={index}`), so a row is
 * whatever message currently sits at its index. The chat feeds the runtime an
 * end-anchored window (`lib/message-window.ts`), which slides by one row for
 * every row appended once a chat passes it: on a new turn every index then
 * pointed at a different message, each row swapped component (user for
 * assistant) or content, and every card, form and tool view in the thread was
 * unmounted and drawn again, losing what was typed into it (measured on mai,
 * 2026-10-08: six cards removed 301 ms after a plain "reply ok" was sent).
 *
 * Here a row keeps its key for as long as its message keeps its id, wherever
 * it moves. Two kinds of message change their id in place:
 *
 * - A reply that takes in its own earlier entries. The converter keys a reply
 *   by its first transcript entry (`msg-seq-<n>`), so when older history
 *   brings in the start of the reply the opening page ended on, the same reply
 *   comes back under an older id (`msg-seq-121` became `msg-seq-43` on
 *   8885b3a2). Its newest entry is the same, so a row whose message vanished
 *   hands its key to the message that now holds its newest entry.
 * - The running reply. assistant-ui's own "Thinking" placeholder gets a fresh
 *   random id on every store update while the reply has not started, the
 *   streaming overlay has no transcript seq (a positional `msg-<index>` id),
 *   and the first durable row gives the reply its `msg-seq-<n>` id. A row with
 *   no transcript entry whose message vanished and was replaced, in the same
 *   slot (right after the same row as before) and with the same role, hands its
 *   key to the replacement, which is exactly what the positional keys did for
 *   that one row.
 *
 * A row with transcript entries never hands its key on by slot: on 8885b3a2 at
 * 390 the reply that took in its earlier entries left its key, and so its DOM
 * element, to the 34 px row of the same role that came in ahead of it, and the
 * reply itself remounted with its card (the review of 2026-10-13,
 * prepend-anchor.tsx).
 */

export type RowIdentity = {
  readonly id: string;
  readonly role: string;
  /**
   * The newest transcript seq the message covers; null or absent while it has none (the running reply, a send not
   * yet written).
   */
  readonly newestSeq?: number | null;
};

export type KeyedRow = RowIdentity & { readonly key: string };

export type RowKeyState = {
  readonly rows: readonly KeyedRow[];
  /** The next fresh key number; keys are never reused within a list's life. */
  readonly next: number;
};

export const EMPTY_ROW_KEYS: RowKeyState = { rows: [], next: 0 };

const seqOf = (row: RowIdentity) => (typeof row.newestSeq === "number" ? row.newestSeq : null);

/**
 * The keys for `rows`, carried over from `prev` by message id, by newest transcript entry for a message that came
 * back under another id, or by slot for a message with no transcript entry replaced in place.
 */
export function assignRowKeys(prev: RowKeyState, rows: readonly RowIdentity[]): RowKeyState {
  const present = new Set(rows.map((row) => row.id));
  const keyById = new Map<string, string>();
  const indexByKey = new Map<string, number>();
  // The rows whose message is gone, by the newest entry they covered.
  const vanishedBySeq = new Map<number, KeyedRow>();
  prev.rows.forEach((row, index) => {
    keyById.set(row.id, row.key);
    indexByKey.set(row.key, index);
    const seq = seqOf(row);
    if (seq !== null && !present.has(row.id)) vanishedBySeq.set(seq, row);
  });
  const used = new Set<string>();
  const out: KeyedRow[] = [];
  let next = prev.next;
  for (const [index, row] of rows.entries()) {
    let key = keyById.get(row.id);
    if (key !== undefined && used.has(key)) key = undefined;
    const seq = seqOf(row);
    if (key === undefined && seq !== null) {
      // The same newest entry under another id: the message took in its own earlier entries.
      const same = vanishedBySeq.get(seq);
      if (same && same.role === row.role && !used.has(same.key)) key = same.key;
    }
    if (key === undefined) {
      // The slot this row fills: the old row that followed its predecessor
      // (or the old first row). Only a vanished message of the same role with
      // no transcript entry hands its key on; a message still in the list
      // keeps its own.
      const after = index === 0 ? -1 : indexByKey.get(out[index - 1].key);
      const candidate = after === undefined ? undefined : prev.rows[after + 1];
      if (
        candidate &&
        seqOf(candidate) === null &&
        !present.has(candidate.id) &&
        candidate.role === row.role &&
        !used.has(candidate.key)
      ) {
        key = candidate.key;
      }
    }
    if (key === undefined) {
      key = `row-${next}`;
      next += 1;
    }
    used.add(key);
    out.push(seq === null ? { id: row.id, role: row.role, key } : { id: row.id, role: row.role, newestSeq: seq, key });
  }
  return { rows: out, next };
}
