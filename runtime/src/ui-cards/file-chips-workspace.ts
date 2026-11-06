import { resolveToolWorkspaceId } from "../workspaces/tools/shared.js";
import { cardOffersFiles } from "./file-chips.js";
import type { CardRecord } from "./types.js";

/**
 * The workspace a card's files are in, for the chat to open one in a tab beside it (`ui.cards.get` names it as
 * `filesWorkspaceId`). A list of files offers paths relative to the workspace the agent's file tools write to when a
 * call names none, so it is resolved the way those tools resolve it (`resolveToolWorkspaceId`): the chat's project's
 * workspace, else, in a chat with no project, the agent's own. Read when the card is read, as a workspace picture's
 * workspace is (`media.ts`), never stored. Null for a card that offers no files, or when no workspace is known; the
 * chips then draw their names without opening anything.
 */
export function cardFilesWorkspace(card: Pick<CardRecord, "spec" | "sessionKey" | "ownerAgentId">): string | null {
  if (!cardOffersFiles(card.spec)) {
    return null;
  }
  const chosen = resolveToolWorkspaceId(undefined, {
    sessionKey: card.sessionKey,
    ...(card.ownerAgentId ? { agentId: card.ownerAgentId } : {}),
  });
  return chosen.ok ? chosen.workspaceId : null;
}
