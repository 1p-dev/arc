/**
 * Where a set of files received from another instance lands, and who writes it.
 *
 * ONE RULE, ONE OWNER, AND THE READER IS ITS TEST. A chat is told that files
 * "arrived in folder X". That sentence is a lie unless whoever the files are FOR
 * can open X, so the destination is chosen by asking who reads it, never by
 * asking who is convenient to write as (`{a80}`'s ruling, 2026-09-21):
 *
 *   1. `project`        The chat is filed in a project: that project's default
 *                       workspace. Written by the instance's DEFAULT agent, whose
 *                       `manage` comes from the chat's own project link (the
 *                       store refuses a default workspace whose link is not
 *                       `manage`). Read by the chat's agent through the same link.
 *   2. `chat_agent`     Otherwise, the OWN workspace of the LOCAL agent the chat
 *                       belongs to, written under that agent's own authority as
 *                       its canonical owner. On a host that is the published
 *                       agent; on an importer's teammate arm it is the local
 *                       agent that asked. A JAILED agent passes the access layer
 *                       to its own workspace (pinned). That its jail's own view
 *                       of the filesystem shows this folder is NOT proven by any
 *                       test here: it needs a jailed agent on a real backend.
 *   3. `default_agent`  Only when the chat has NO local agent, which is a
 *                       person's direct chat with an imported agent: the default
 *                       agent's own workspace, which the person opens in the
 *                       workspace UI.
 *
 * WHY NOT ALWAYS THE DEFAULT AGENT. Measured, not assumed: an agent's workspace
 * is private to it, so the hosted agent is refused
 * `workspace_owned_by_another_agent` on the default agent's workspace, and the
 * default agent is refused the same on the hosted agent's. Landing a host's
 * files in the default agent's workspace would tell the published agent about a
 * folder it cannot open. `transfer-destination.test.ts` pins both refusals.
 *
 * NO HOST OR IMPORTER BRANCH. The chat's own agent decides all three: an
 * imported agent has no local resource principal, which is the whole of what
 * separates case 3 from case 2, and that question has an owner already.
 *
 * THE FOLDER IS THIS INSTANCE'S, NEVER THE PEER'S. One fixed inbox, and beneath
 * it a name derived from the set id by this instance. Two sets that carry the
 * same relative paths never meet, so publishing never has to judge an
 * overwrite, and no peer-chosen string is needed to say where a set landed.
 *
 * REUSE. `resolveSessionProjectWorkspace`, `resolveAgentIdFromSessionKey`,
 * `agentHasLocalResourcePrincipal`, `getAgentWorkspaceIdSync`,
 * `resolveDefaultAgentId`. New mechanism count: zero.
 */

import { createHash } from "node:crypto";
import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { agentHasLocalResourcePrincipal } from "../../agents/policy/local-resource-principal.js";
import { resolveSessionProjectWorkspace } from "../../agents/session-project-workspace.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { getAgentWorkspaceIdSync } from "../../workspaces/manager.js";

/** The one folder received sets live under, in whichever workspace the rule picks. */
export const A2A_TRANSFER_INBOX_FOLDER = "inbox";

/** Which arm of the rule answered. For a log line and a test, never for a peer. */
export type A2aTransferDestinationRule = "project" | "chat_agent" | "default_agent";

export type A2aTransferDestination = {
  rule: A2aTransferDestinationRule;
  workspaceId: string;
  /** The LOCAL agent whose authority writes the files. Never the peer's, never an imported agent. */
  actorAgentId: string;
  /** The chat the set belongs to: under rule 1 it is what scopes the actor to the project. */
  sessionKey: string;
  /** Workspace-relative, chosen here: `<inbox>/<tag>`. Relative paths are kept beneath it. */
  folder: string;
};

/**
 * This instance's own name for a set, short enough to read in a folder listing.
 *
 * A digest rather than a prefix of the id: the id is the address of the set on
 * the other instance's route, and a folder name is something a person sees.
 */
export function a2aTransferSetTag(setId: string): string {
  return createHash("sha256").update(setId).digest("hex").slice(0, 8);
}

/** The workspace-relative folder one set lands in. The rule picks the workspace; this never varies with it. */
export function a2aTransferInboxFolder(setId: string): string {
  return `${A2A_TRANSFER_INBOX_FOLDER}/${a2aTransferSetTag(setId)}`;
}

/**
 * The destination for one set in one chat, or null.
 *
 * Null means `destination_unavailable`, said in both chats: the rule reached an
 * agent that has no registered workspace, which is an instance still booting or
 * a registration that was removed.
 */
export function resolveA2aTransferDestination(params: {
  sessionKey: string;
  setId: string;
  config?: PlayerOneConfig;
}): A2aTransferDestination | null {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return null;
  }
  const folder = a2aTransferInboxFolder(params.setId);
  const defaultAgentId = resolveDefaultAgentId(params.config ?? loadConfig());

  const project = resolveSessionProjectWorkspace(sessionKey);
  if (project) {
    return { rule: "project", workspaceId: project.workspaceId, actorAgentId: defaultAgentId, sessionKey, folder };
  }

  const chatAgentId = resolveAgentIdFromSessionKey(sessionKey);
  const local = agentHasLocalResourcePrincipal(chatAgentId);
  const actorAgentId = local ? chatAgentId : defaultAgentId;
  const workspaceId = getAgentWorkspaceIdSync(actorAgentId);
  if (!workspaceId) {
    return null;
  }
  return { rule: local ? "chat_agent" : "default_agent", workspaceId, actorAgentId, sessionKey, folder };
}
