/**
 * "These teams changed", as an in-process event: ids only. The gateway turns
 * it into `teams.changed` for every operator connection that may read teams
 * (`gateway/server/teams-events.ts`), and the page reads `teams.list` or
 * `teams.get` again with its own scope. A change to a team's projects is not
 * announced here: `project.link` and `project.unlink` already emit
 * `projects.updated`.
 *
 * The shape of `sharing/events.ts`: a set of listeners, and a listener that
 * throws never stops the others or the writer.
 */

export type TeamsChange = { teamIds: string[] };

type TeamsListener = (change: TeamsChange) => void;

const LISTENERS = new Set<TeamsListener>();

export function onTeamsChanged(listener: TeamsListener): () => void {
  LISTENERS.add(listener);
  return () => {
    LISTENERS.delete(listener);
  };
}

/** Announce a write to these teams. Nothing is sent for an empty list. */
export function emitTeamsChanged(teamIds: readonly string[]): void {
  const ids = [...new Set(teamIds)].toSorted();
  if (ids.length === 0) {
    return;
  }
  for (const listener of LISTENERS) {
    try {
      listener({ teamIds: [...ids] });
    } catch {
      /* a listener's failure is its own */
    }
  }
}
