/**
 * The store facts an Arc app's project fence asks (`apps/permissions/`, `AppProjectLookup`), for the gate
 * (`server-methods.ts`) and the broadcaster (`server-broadcast.ts`). The fence is pure and the permissions folder a
 * leaf, so the project store and the session store's key resolution come in from here.
 *
 * - A session's project is its row in `session_projects`, the Default Project when it has none.
 * - The canonical key is the one `loadSessionEntry` reads (`resolveSessionStoreKey`), so the fence checks the session
 *   a handler will reach and not only the spelling it was sent.
 * - A job is in a project when the project links it. The project store throws for a project it no longer holds (the
 *   app's own was deleted after it opened), and that job is not in it.
 */

import type { AppProjectLookup } from "../apps/permissions/index.js";
import { loadConfig } from "../config/config.js";
import { getProjectLink, getSessionProjectId } from "../projects/store.js";
import { resolveSessionStoreKey } from "./session-utils.lookup.js";

function jobInProject(jobId: string, projectId: string): boolean {
  try {
    return getProjectLink(projectId, "job", jobId) !== null;
  } catch {
    // A project that has gone links nothing; the fence refuses the call.
    return false;
  }
}

export const appProjectLookup: AppProjectLookup = {
  projectOfSession: getSessionProjectId,
  canonicalSessionKey: (sessionKey) => resolveSessionStoreKey({ cfg: loadConfig(), sessionKey }),
  jobInProject,
};
