/**
 * Which project a `teammate` start files its new chat under (A-1125-54). It is
 * the starter's own, as it always was, unless the start names another with
 * `project` (an id or an exact name, as `chat_start`'s `project` takes).
 *
 * Naming one is allowed only for a project the starter's own agent is linked to
 * (`projectMembershipSet`, the operator's own switch: Projects, the agent's
 * links), and one the new session's agent works in. The project is not a
 * security boundary between people on this instance (arc decision of 20 Nov
 * 2026), but it carries what the new session sees: the project's workspace and
 * memory connections and, kept as the one per-project approval, its Vault
 * approvals. So another project's are behind a link the operator made, and
 * `teammate` start cannot reach past it. The agent `main` is linked to every
 * project, so the root chat can start in any.
 *
 * Checked before anything is created. It decides where the chat is filed and
 * nothing else: the new session's lead chain is the starter's as ever, and every
 * rule a start already passes (the harness start rules, the project roster of
 * the starter's own project) is applied by the callers, not replaced here.
 */

import {
  getProject,
  getSessionProjectId,
  hasSessionProjectAssignment,
  projectMembershipSet,
  resolveProjectIdByIdOrName,
} from "../../projects/store.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";

export type StartProjectDeps = {
  /** The id of the project a value names (its id, or its exact name); throws `project_not_found` or `project_name_ambiguous`. */
  resolveProject: (value: string) => string;
  projectName: (projectId: string) => string | null;
  /** The agents linked to the project. */
  memberAgents: (projectId: string) => ReadonlySet<string>;
  sessionProject: (sessionKey: string) => string;
  /** Whether the session has a project on record (`sessionProject` answers the Default Project for one without). */
  sessionHasProject: (sessionKey: string) => boolean;
};

export const DEFAULT_START_PROJECT_DEPS: StartProjectDeps = {
  resolveProject: resolveProjectIdByIdOrName,
  projectName: (projectId) => getProject(projectId)?.name ?? null,
  memberAgents: (projectId) => projectMembershipSet(projectId, "agent"),
  sessionProject: getSessionProjectId,
  sessionHasProject: hasSessionProjectAssignment,
};

export type StartProjectAnswer =
  /** `projectId` is set only when the chat is filed somewhere other than where the starter is. */
  { ok: true; projectId?: string } | { ok: false; status: "error" | "forbidden"; error: string };

const refuse = (status: "error" | "forbidden", error: string): StartProjectAnswer => ({ ok: false, status, error });

const memberOf = (members: ReadonlySet<string>, agentId: string): boolean =>
  [...members].some((member) => normalizeAgentId(member) === normalizeAgentId(agentId));

export function readStartProject(
  params: {
    raw: unknown;
    starterKey: string;
    targetAgentId: string;
    /** The turn that starts this was started by an Arc app's message (`TurnOrigin.viaApp`). */
    viaApp?: boolean;
  },
  deps: StartProjectDeps = DEFAULT_START_PROJECT_DEPS,
): StartProjectAnswer {
  if (params.raw === undefined || params.raw === null) {
    return { ok: true };
  }
  const named = typeof params.raw === "string" ? params.raw.trim() : "";
  if (!named) {
    return refuse("error", "project must be a project's id or its exact name. Nothing was started.");
  }
  let projectId: string;
  try {
    projectId = deps.resolveProject(named);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    if (reason === "project_name_ambiguous") {
      return refuse(
        "error",
        `More than one project is named "${named}": give its id (project_list shows them). Nothing was started.`,
      );
    }
    if (reason === "project_not_found") {
      return refuse(
        "error",
        `No project has the id or name "${named}" (project_list shows them). Nothing was started.`,
      );
    }
    return refuse("error", "The project could not be looked up, so nothing was started.");
  }
  const starterKey = params.starterKey.trim();
  if (params.viaApp === true) {
    // An app reaches its own project and nothing in another, and the chat it drives is filed there:
    // a turn its message started may file a new chat only where its own chat is. Asked before the starter's links:
    // no roster is read for an app's turn. A chat with no project on record may not name one, its default included.
    if (!starterKey || !deps.sessionHasProject(starterKey)) {
      return refuse(
        "forbidden",
        "A chat an app drives has no project on record, so it cannot name one. Nothing was started.",
      );
    }
    if (deps.sessionProject(starterKey) !== projectId) {
      return refuse(
        "forbidden",
        `A chat an app drives starts chats in its own project only, and "${deps.projectName(projectId) ?? named}" is another. Nothing was started.`,
      );
    }
    return { ok: true };
  }
  if (starterKey && deps.sessionProject(starterKey) === projectId) {
    // Where the starter already is: the same as naming none.
    return { ok: true };
  }
  const label = deps.projectName(projectId) ?? named;
  const members = deps.memberAgents(projectId);
  const starterAgent = starterKey ? resolveAgentIdFromSessionKey(starterKey) : "";
  if (!starterAgent || !memberOf(members, starterAgent)) {
    return refuse(
      "forbidden",
      `Your agent${starterAgent ? ` "${starterAgent}"` : ""} is not linked to the project "${label}", so you cannot start a chat there. ` +
        "Ask the operator to link it (the project's agents), or start in a project it is linked to. Nothing was started.",
    );
  }
  if (!memberOf(members, params.targetAgentId)) {
    return refuse(
      "forbidden",
      `Agent "${params.targetAgentId}" is not linked to the project "${label}", so it cannot work there. Nothing was started.`,
    );
  }
  return { ok: true, projectId };
}
