/**
 * `teams.changed { teamIds }`, from every write to a team or its members
 * (`teams/write.ts`, `teams/forget.ts`) to every operator page.
 *
 * WHO HEARS IT. Every operator connection that may read teams (the READ guard
 * in `server-broadcast.ts`): a team is drawn on the Teams page of whichever
 * project the page shows, so there is no narrower set to send it to. Ids only;
 * each page reads `teams.list` or `teams.get` again with its own scope. A
 * change to a team's projects is `projects.updated`, sent by the projects
 * store.
 *
 * Its own module so the wiring is tested without booting a gateway.
 */

import { onTeamsChanged } from "../../teams/events.js";
import { TEAMS_CHANGED_EVENT } from "../../teams/types.js";

export function wireTeamsChangedEvents(params: { broadcast: (event: string, payload: unknown) => void }): () => void {
  return onTeamsChanged((change) => {
    params.broadcast(TEAMS_CHANGED_EVENT, change);
  });
}
