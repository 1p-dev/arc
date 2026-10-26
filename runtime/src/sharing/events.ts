/**
 * "A share changed", as an in-process event: ids and numbers only (D30). The
 * gateway turns it into `shares.changed` for every operator connection
 * (`gateway/server/shares-events.ts`), and the page re-reads `shares.list` or
 * `shares.get` with its own scope. `rev` is a process-wide counter, so a page
 * can drop a frame older than one it already applied.
 *
 * The shape of `panels/events.ts`: a set of listeners, and a listener that
 * throws never stops the others or the writer.
 */

export type SharesChange = { shareId?: string; sessionKey?: string; rev: number };

type SharesListener = (change: SharesChange) => void;

const LISTENERS = new Set<SharesListener>();
let rev = 0;

export function onSharesChanged(listener: SharesListener): () => void {
  LISTENERS.add(listener);
  return () => {
    LISTENERS.delete(listener);
  };
}

export function emitSharesChanged(change: { shareId?: string; sessionKey?: string | null }): void {
  rev += 1;
  const frame: SharesChange = {
    ...(change.shareId ? { shareId: change.shareId } : {}),
    ...(change.sessionKey ? { sessionKey: change.sessionKey } : {}),
    rev,
  };
  for (const listener of LISTENERS) {
    try {
      listener(frame);
    } catch {
      /* a listener's failure is its own */
    }
  }
}
