/**
 * The store facts an Arc app's project fence asks (`apps/permissions/`, `AppProjectLookup`), for the gate
 * (`server-methods.ts`) and the broadcaster (`server-broadcast.ts`). The fence is pure and the permissions folder a
 * leaf, so the project store and the session store's key resolution come in from here.
 *
 * - A session's project is its row in `session_projects`, the Default Project when it has none.
 * - The canonical key is the one `loadSessionEntry` reads (`resolveSessionStoreKey`), so the fence checks the session
 *   a handler will reach and not only the spelling it was sent.
 * - An id the fence reads out of a request's values is placed by the link table: the projects that link an entity of
 *   any type under it (`entityProjects`), whether it is a project's own id (`isProject`), and, for a bare chat alias,
 *   the project of the chat it names when that chat has a row (`filedProjectOfSession`).
 * - A job is in a project when the project links it. The project store throws for a project it no longer holds (the
 *   app's own was deleted after it opened), and that job is not in it.
 */

import type { AppProjectLookup } from "../apps/permissions/index.js";
import { isPretendProject } from "../arc-live/pretend.js";
import { getOperatorRequest } from "../channels/operator/registry.js";
import { operatorRequestSourceChat } from "../channels/operator/request-entries.js";
import { loadConfig } from "../config/config.js";
import {
  getProject,
  getProjectLink,
  getSessionProjectId,
  hasSessionProjectAssignment,
  listProjectIdsLinkingEntityId,
} from "../projects/store.js";
import { resolveSessionStoreKey } from "./session-utils.lookup.js";

function jobInProject(jobId: string, projectId: string): boolean {
  try {
    return getProjectLink(projectId, "job", jobId) !== null;
  } catch {
    // A project that has gone links nothing; the fence refuses the call.
    return false;
  }
}

function isProject(value: string): boolean {
  try {
    return getProject(value) !== null;
  } catch {
    return false;
  }
}

export const appProjectLookup: AppProjectLookup = {
  projectOfSession: getSessionProjectId,
  canonicalSessionKey: (sessionKey) => resolveSessionStoreKey({ cfg: loadConfig(), sessionKey }),
  jobInProject,
  // A read that fails is no answer: it throws, and the fence refuses the call.
  entityProjects: listProjectIdsLinkingEntityId,
  isProject,
  filedProjectOfSession: (sessionKey) =>
    hasSessionProjectAssignment(sessionKey) ? getSessionProjectId(sessionKey) : null,
  // The pretend projects come from the live config on every call, and a config that cannot be read throws: the fence
  // refuses the call (`arc-live/pretend.ts`).
  isPretendProject: (projectId) => isPretendProject(projectId),
  // Every chat an answer/dismiss reaches is read from the stored request, never
  // from what the app sent (`apps/permissions/pretend-fence.ts`): both the
  // asking chat (`source.sessionKey`) and any explicit `replyTo` target must
  // sit in the pretend project, failing closed when either cannot be placed.
  sessionOfRequest: (requestId) => {
    const request = getOperatorRequest(requestId);
    if (!request) {
      return null;
    }
    const asker = operatorRequestSourceChat(request.source) ?? null;
    const replyTo = request.replyTo?.trim();
    if (!asker) {
      return replyTo || null;
    }
    return replyTo && replyTo !== asker ? [asker, replyTo] : asker;
  },
};
