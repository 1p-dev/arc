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
 * it moves. The one exception is a message whose id changes in place: the
 * running reply. assistant-ui's own "Thinking" placeholder gets a fresh
 * random id on every store update while the reply has not started, the
 * streaming overlay has no transcript seq (a positional `msg-<index>` id),
 * and the first durable row gives the reply its `msg-seq-<n>` id. A row whose
 * message vanished and was replaced, in the same slot (right after the same
 * row as before) and with the same role, hands its key to the replacement,
 * which is exactly what the positional keys did for that one row.
 */

export type RowIdentity = { readonly id: string; readonly role: string };

export type KeyedRow = RowIdentity & { readonly key: string };

export type RowKeyState = {
  readonly rows: readonly KeyedRow[];
  /** The next fresh key number; keys are never reused within a list's life. */
  readonly next: number;
};

export const EMPTY_ROW_KEYS: RowKeyState = { rows: [], next: 0 };

/** The keys for `rows`, carried over from `prev` by message id, or by slot for a message replaced in place. */
export function assignRowKeys(prev: RowKeyState, rows: readonly RowIdentity[]): RowKeyState {
  const keyById = new Map<string, string>();
  const indexByKey = new Map<string, number>();
  prev.rows.forEach((row, index) => {
    keyById.set(row.id, row.key);
    indexByKey.set(row.key, index);
  });
  const present = new Set(rows.map((row) => row.id));
  const used = new Set<string>();
  const out: KeyedRow[] = [];
  let next = prev.next;
  for (const [index, row] of rows.entries()) {
    let key = keyById.get(row.id);
    if (key !== undefined && used.has(key)) key = undefined;
    if (key === undefined) {
      // The slot this row fills: the old row that followed its predecessor
      // (or the old first row). Only a vanished message of the same role hands
      // its key on; a message still in the list keeps its own.
      const after = index === 0 ? -1 : indexByKey.get(out[index - 1].key);
      const candidate = after === undefined ? undefined : prev.rows[after + 1];
      if (candidate && !present.has(candidate.id) && candidate.role === row.role && !used.has(candidate.key)) {
        key = candidate.key;
      }
    }
    if (key === undefined) {
      key = `row-${next}`;
      next += 1;
    }
    used.add(key);
    out.push({ id: row.id, role: row.role, key });
  }
  return { rows: out, next };
}
