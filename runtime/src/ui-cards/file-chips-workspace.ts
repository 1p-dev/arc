import { getProject } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { requireWorkspaceAccess, type WorkspaceCallerContext } from "../workspaces/access.js";
import { resolveToolWorkspaceId } from "../workspaces/tools/shared.js";
import { cardOffersFiles } from "./file-chips.js";
import { chatRefusingSecrets } from "./secret-chats.js";
import type { CardRecord } from "./types.js";

/** What the lookup reads; the defaults are the stores, a test hands in its own. */
export type FilesWorkspaceDeps = {
  /** A project's own workspace, or null when it has none. */
  projectWorkspace: (projectId: string) => string | null;
  /** An agent's own workspace (`kind = 'agent'`), or null. */
  agentWorkspace: (agentId: string) => string | null;
  /** Whether the caller may use the workspace, under the access rules the file tools hold to. */
  canUse: (workspaceId: string, context: WorkspaceCallerContext) => Promise<boolean>;
  /** A chat that takes nothing in from the operator's side (a hosted A2A chat, a jailed agent's): no files open there. */
  closedChat: (card: Pick<CardRecord, "sessionKey" | "ownerAgentId">) => boolean;
};

export const defaultFilesWorkspaceDeps: FilesWorkspaceDeps = {
  projectWorkspace: (projectId) => {
    try {
      return getProject(projectId)?.defaultWorkspaceId ?? null;
    } catch {
      return null;
    }
  },
  // No session and no name: the file tools' last step, the agent's own workspace.
  agentWorkspace: (agentId) => {
    const chosen = resolveToolWorkspaceId(undefined, { agentId });
    return chosen.ok ? chosen.workspaceId : null;
  },
  canUse: (workspaceId, context) =>
    requireWorkspaceAccess(workspaceId, context, "use").then(
      () => true,
      () => false,
    ),
  closedChat: (card) => chatRefusingSecrets(card) !== null,
};

/**
 * The workspace a card's files are in, for the chat to open one in a tab beside it (`ui.cards.get` names it as
 * `filesWorkspaceId`). A list of files offers paths relative to the workspace the agent's file tools wrote to when a
 * call named none: the project the chat was in when the card was shown (the card's `projectId`, held at `ui_show`, so
 * a chat moved to another project later never points the chips at that project's files, and recorded in the
 * `ui_show` result so a rebuild keeps it), else, for a card shown with no project, the agent's own. The
 * card's agent must be able to use it, and a chat closed to the operator's side (`chatRefusingSecrets`) names none.
 * The same workspace holds the pictures a card's Markdown field shows. Read when the card is read, never stored. Null
 * for a card that offers no files and has no Markdown field, or when no workspace is known or
 * allowed; the chips then draw their names without opening anything.
 */
/** A card with a Markdown field draws the workspace pictures in it from the same workspace (operator, 2026-11-07). */
function holdsMarkdownField(spec: CardRecord["spec"]): boolean {
  return (spec.components ?? []).some(
    (component) => component.component === "TextField" && (component as { variant?: unknown }).variant === "markdown",
  );
}

export async function cardFilesWorkspace(
  card: Pick<CardRecord, "spec" | "sessionKey" | "ownerAgentId" | "projectId">,
  deps: FilesWorkspaceDeps = defaultFilesWorkspaceDeps,
): Promise<string | null> {
  if ((!cardOffersFiles(card.spec) && !holdsMarkdownField(card.spec)) || deps.closedChat(card)) {
    return null;
  }
  const projectId = card.projectId && card.projectId !== DEFAULT_PROJECT_ID ? card.projectId : null;
  // A card shown in a project opens that project's files or none: when the project is gone or has no workspace now,
  // the agent's own workspace is not where its files were. Only a card shown with no project falls back to it.
  const workspaceId = projectId
    ? deps.projectWorkspace(projectId)
    : card.ownerAgentId
      ? deps.agentWorkspace(card.ownerAgentId)
      : null;
  if (!workspaceId) {
    return null;
  }
  const context: WorkspaceCallerContext = {
    sessionKey: card.sessionKey,
    ...(card.ownerAgentId ? { agentId: card.ownerAgentId } : {}),
    ...(projectId ? { projectId } : {}),
  };
  return (await deps.canUse(workspaceId, context)) ? workspaceId : null;
}
