/**
 * `apps.changed { rev }`, from every write of the apps service (`apps/events.ts`) to every operator page.
 *
 * WHO HEARS IT. Every operator connection that may call `apps.list` and `apps.placements`, which ask the write
 * scope because they read every project's workspace (the WRITE guard in `server-broadcast.ts`): the menu, the
 * Dashboard and the tabs' add menu are on every page, so there is no narrower set. The revision only; each page reads
 * `apps.list` or `apps.placements` again.
 *
 * Its own module so the wiring is tested without booting a gateway.
 */

import { APPS_CHANGED_EVENT, onAppsChanged } from "../../apps/events.js";

export function wireAppsChangedEvents(params: { broadcast: (event: string, payload: unknown) => void }): () => void {
  return onAppsChanged((change) => {
    params.broadcast(APPS_CHANGED_EVENT, change);
  });
}
