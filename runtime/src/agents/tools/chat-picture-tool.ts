import { Type } from "@sinclair/typebox";
import { loadConfig } from "../../config/config.js";
import { resolveSessionStoreKey } from "../../gateway/session-utils.lookup.js";
import { type ChatPictureChoice, ChatPictureError, setChatPicture } from "../../sidebar/chat-picture.js";
import { stringEnum } from "../schema/typebox.js";
import { readChatPictureSource } from "./chat-picture-file.js";
import { type ChatPictureCaller, resolveChatPictureTarget } from "./chat-picture-target.js";
import { type AnyAgentTool, jsonResult, readStringParam, ToolInputError } from "./common.js";

const ChatPictureToolSchema = Type.Object({
  kind: stringEnum(["icon", "image", "initials"], {
    description:
      "icon: wear the icon named in value. image: wear the image file named in value. initials: take the picture off and show the title's letters.",
  }),
  value: Type.Optional(
    Type.String({
      description:
        "icon: lucide:<name>, or an Iconify mdi:<name>, ph:<name> or tabler:<name>. image: the path of a PNG, JPEG or WebP file of at most 2 MB, relative to its workspace.",
    }),
  ),
  workspaceId: Type.Optional(
    Type.String({
      description:
        "image: the workspace the file is in, your own or that of the current chat's project. Default: the project's, or your own in a chat without one.",
    }),
  ),
  sessionKey: Type.Optional(
    Type.String({
      description: "The session key of the chat to change, any chat you can see. Default: the current chat.",
    }),
  ),
});

export type ChatPictureToolOptions = Omit<ChatPictureCaller, "sessionKey"> & {
  agentSessionKey?: string;
};

/** The chat the agent is in, by the key its row has: the main chat can go by its short name. */
function currentChatKey(agentSessionKey: string | undefined): string {
  if (!agentSessionKey?.trim()) {
    throw new ToolInputError("chat_picture requires a current chat");
  }
  return resolveSessionStoreKey({ cfg: loadConfig(), sessionKey: agentSessionKey });
}

function readChoice(
  params: Record<string, unknown>,
  sessionKey: string,
  options: ChatPictureToolOptions,
): ChatPictureChoice {
  const kind = readStringParam(params, "kind", { required: true });
  if (kind === "initials") {
    return { kind };
  }
  if (kind !== "icon" && kind !== "image") {
    throw new ToolInputError("kind must be icon, image or initials");
  }
  const value = readStringParam(params, "value", { required: true });
  if (kind === "icon") {
    return { kind, value };
  }
  const { agentId } = options;
  if (!agentId) {
    throw new ToolInputError("chat_picture takes an image only from an agent");
  }
  const file = { path: value, workspaceId: readStringParam(params, "workspaceId") };
  return { kind, read: (maxBytes) => readChatPictureSource(file, { ...options, agentId, sessionKey }, maxBytes) };
}

/**
 * An agent's half of a chat's picture: an icon, an image from a file it can
 * read, or the letters, for the chat it is in or another it can see. It never
 * fetches an image from an address, and which files it may take one from goes
 * by the chat it is in, whichever chat it changes.
 */
export function createChatPictureTool(options: ChatPictureToolOptions = {}): AnyAgentTool {
  return {
    label: "Chat picture",
    name: "chat_picture",
    description:
      "Set the picture a chat wears in the operator's chat list: an icon, an image from a workspace file, or the letters of its title. Without sessionKey it acts on the current chat.",
    parameters: ChatPictureToolSchema,
    execute: async (_toolCallId, rawArgs) => {
      const params = rawArgs as Record<string, unknown>;
      const sessionKey = currentChatKey(options.agentSessionKey);
      const choice = readChoice(params, sessionKey, options);
      const named = readStringParam(params, "sessionKey");
      try {
        const target = await resolveChatPictureTarget(named, { ...options, sessionKey });
        return jsonResult({ ok: true, ...(await setChatPicture(target, choice)) });
      } catch (error) {
        throw error instanceof ChatPictureError ? new ToolInputError(error.message) : error;
      }
    },
  };
}
