/**
 * `apps.changed { rev }`, from every write of the apps service (`apps/events.ts`) to every operator page.
 *
 * WHO HEARS IT. Every operator connection that may read (the READ guard in `server-broadcast.ts`): the menu, the
 * Dashboard and the tabs' add menu are on every page, so there is no narrower set. The revision only; each page
 * reads `apps.list` or `apps.placements` again with its own scope.
 *
 * Its own module so the wiring is tested without booting a gateway.
 */

import { onAppsChanged } from "../../apps/events.js";

export const APPS_CHANGED_EVENT = "apps.changed";

export function wireAppsChangedEvents(params: { broadcast: (event: string, payload: unknown) => void }): () => void {
  return onAppsChanged((change) => {
    params.broadcast(APPS_CHANGED_EVENT, change);
  });
}
