/**
 * "Arc apps or their placements changed", as an in-process event. Emitted by the apps service after every write;
 * the gateway turns it into `apps.changed` for every operator page (`gateway/server/apps-events.ts`), which reads
 * `apps.list` or `apps.placements` again. Numbers only: what changed is the RPCs' answer.
 *
 * The same shape as `panels/events.ts`: a set of listeners, and a listener that throws never stops the others or
 * the writer.
 */

/** The gateway event's name, owned here so the event list, the scope guard and the wiring import one spelling. */
export const APPS_CHANGED_EVENT = "apps.changed";

export type AppsChange = { rev: number };

type AppsListener = (change: AppsChange) => void;

const APPS_LISTENERS = new Set<AppsListener>();
let rev = 0;

export function onAppsChanged(listener: AppsListener): () => void {
  APPS_LISTENERS.add(listener);
  return () => {
    APPS_LISTENERS.delete(listener);
  };
}

export function emitAppsChanged(): void {
  rev += 1;
  for (const listener of APPS_LISTENERS) {
    try {
      listener({ rev });
    } catch {
      /* ignore */
    }
  }
}
