/**
 * The project a self-hosted phone line's call belongs to, and the account pool that project pays from.
 *
 * Only a line that names no pool of its own (`responsePoolId`) asks this. The project is the one the call's chat is
 * filed in, read under the key the call runs under (`voice:<number>`), as everything that runs on the call reads it. A
 * caller with no chat yet is in the Default Project, where the plugin files new ones.
 *
 * Only the project's pools are asked, through the shared rule (`resolveSessionPoolChoice`): a pool set on the chat or on
 * its agent pays for that chat's own turns, never for a call.
 */

import { isPoolFenceSeen } from "../agents/routing/pool-fence-seen.js";
import { readAgentPoolStrict } from "../agents/routing/pools-store.js";
import { resolveSessionPoolChoice } from "../agents/routing/session-pool-rule.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { readProjectName } from "../projects/ancestry.js";
import {
  DEFAULT_PROJECT_ID,
  readProjectPoolPolicyStrict,
  readSessionProjectIdStrict,
  UNREADABLE_PROJECT_ID,
} from "../projects/pool-read.js";

export type PhoneLineProject = { id: string; name: string };

export type PhoneLineProjectPool =
  /** No pool id: the project has no pools set, and the Default Pool pays. */
  { kind: "read"; project: PhoneLineProject; poolId?: string } | { kind: "unreadable"; project: PhoneLineProject };

/** The pool a project pays a phone line's calls from. */
export function readProjectLinePool(projectId: string): PhoneLineProjectPool {
  let project: PhoneLineProject = { id: projectId, name: projectId };
  try {
    const name = readProjectName(getPlayerOneDb(), projectId)?.trim();
    project = { id: projectId, name: name || (projectId === DEFAULT_PROJECT_ID ? "Default Project" : projectId) };
  } catch {
    return { kind: "unreadable", project };
  }
  const choice = resolveSessionPoolChoice(
    { projectId },
    { readProjectPoolPolicyStrict, readAgentPoolStrict, isPoolFenceSeen },
  );
  if (choice.kind === "unreadable") {
    return { kind: "unreadable", project };
  }
  return { kind: "read", project, ...(choice.kind === "selected" ? { poolId: choice.poolId } : {}) };
}

/** The pool of the project a call's chat is in; with no key, of a caller who has no chat yet. */
export function readCallProjectPool(sessionKey: string | undefined): PhoneLineProjectPool {
  let projectId: string;
  try {
    projectId = (sessionKey ? readSessionProjectIdStrict(sessionKey) : undefined) ?? DEFAULT_PROJECT_ID;
  } catch {
    return { kind: "unreadable", project: { id: UNREADABLE_PROJECT_ID, name: "a project that couldn't be read" } };
  }
  return readProjectLinePool(projectId);
}

/** For the operator: why this project decides who pays for the line, and both ways to change it. */
export function phoneLineProjectFix(project: Pick<PhoneLineProject, "name">): string {
  return `The line names no pool of its own, so its call pays from the pool of its chat's project (${project.name}). To change that, set the project's Account pools, or name a pool for the line as responsePoolId in the voice-call plugin's config.`;
}
