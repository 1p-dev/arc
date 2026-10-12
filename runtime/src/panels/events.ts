/**
 * "A chat's tabs changed", as an in-process event. Emitted by the panels
 * service after every write; the gateway turns it into `panels.changed` for
 * the pages that have the chat open (`gateway/server/panels-events.ts`), which
 * read `panels.get` again. Numbers only: what the tabs are is the RPC's answer.
 *
 * The same shape as `ui-cards/events.ts`: a set of listeners, and a listener
 * that throws never stops the others or the writer.
 */

export type PanelsChange = { sessionKey: string; rev: number };

type PanelsListener = (change: PanelsChange) => void;

const PANELS_LISTENERS = new Set<PanelsListener>();

export function onPanelsChanged(listener: PanelsListener): () => void {
  PANELS_LISTENERS.add(listener);
  return () => {
    PANELS_LISTENERS.delete(listener);
  };
}

export function emitPanelsChanged(change: PanelsChange): void {
  if (!change.sessionKey) {
    return;
  }
  for (const listener of PANELS_LISTENERS) {
    try {
      listener({ sessionKey: change.sessionKey, rev: change.rev });
    } catch {
      /* ignore */
    }
  }
}
