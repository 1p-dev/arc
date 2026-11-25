import { assignChatsToFolder, createChatFolder } from "../../chat-folders/store.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { getSessionProjectId } from "../../projects/store.js";

/**
 * File the sessions a place moved into a chat folder of the caller's Project,
 * through the chat_folders store (the same writes and checks as the
 * `chat_folders` tool's assign and create): the folder by its id or exact name,
 * made when no folder has that name. A session of another Project is refused
 * by the store, and the whole filing with it; the place itself stands.
 */
export function fileInChatFolder(params: {
  callerKey: string;
  sessionKeys: string[];
  folder: string;
}): { folder: string; filed: number } | { folder: string; error: string } {
  const { folder, sessionKeys } = params;
  try {
    const projectId = getSessionProjectId(params.callerKey);
    try {
      assignChatsToFolder(projectId, sessionKeys, folder);
    } catch (error) {
      if (!formatErrorMessage(error).includes("chat_folder_not_found")) {
        throw error;
      }
      createChatFolder(projectId, { name: folder, sessionKeys });
    }
    return { folder, filed: sessionKeys.length };
  } catch (error) {
    return {
      folder,
      error: `The sessions were placed but not filed into ${folder}: ${formatErrorMessage(error)}`,
    };
  }
}
