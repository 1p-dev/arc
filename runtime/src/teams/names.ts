/**
 * A team's name as a person reads it, and whether a project already has a
 * team of that name. Two teams of one name in a project read as one team on
 * the Teams page and to an agent choosing who does the work, so a copy is
 * refused a name a team in its projects already has (`duplicateTeam`), and
 * `team_admin` refuses to create a second team of a name in the chat's
 * project, comparing names the same way.
 *
 * Reads only, through the store and the projects store; a write calls the
 * check inside its own write lock, so two at once cannot both take a name.
 */

import { getProject } from "../projects/store.js";
import { teamProjectIds } from "./project-links.js";
import { listTeamRecords } from "./store.js";
import { teamRefusal, type TeamRefusal } from "./types.js";

/** The same name, as a person reads it: trimmed, case and Unicode form folded. */
export function sameTeamName(a: string, b: string): boolean {
  const fold = (name: string) => name.trim().normalize("NFC").toLowerCase();
  return fold(a) === fold(b);
}

/**
 * The refusal for a copy's name that a team in any of these projects already
 * has, naming the project and that team, or null. `exceptId` is the copy,
 * which is not its own rival.
 */
export function teamNameTakenRefusal(
  name: string,
  projectIds: readonly string[],
  exceptId: string,
): TeamRefusal | null {
  const projectsOf = teamProjectIds();
  for (const record of listTeamRecords()) {
    if (record.id === exceptId || !sameTeamName(record.name, name)) {
      continue;
    }
    const shared = (projectsOf[record.id] ?? []).find((projectId) => projectIds.includes(projectId));
    if (shared !== undefined) {
      const project = getProject(shared)?.name ?? shared;
      return teamRefusal(
        "team_name_taken",
        `${project} already has a team named ${record.name}. Give the copy another name.`,
        "name",
      );
    }
  }
  return null;
}
