import { Type } from "@sinclair/typebox";
import {
  INITIALS_COLOR_PAIR_NAMES,
  formatInitialsAvatarValue,
  isInitialsColorPairName,
  normalizeInitialsHex,
  normalizeInitialsLetters,
  parseInitialsAvatarValue,
  type InitialsColor,
} from "../../canon/initials-avatar.js";
import { loadConfig } from "../../config/config.js";
import { resolveSessionStoreKey } from "../../gateway/session-utils.lookup.js";
import type { SidebarChatPicture } from "../../sidebar/chat-picture-fields.js";
import { type ChatPictureChoice, ChatPictureError, setChatPicture } from "../../sidebar/chat-picture.js";
import { stringEnum } from "../schema/typebox.js";
import { readChatPictureSource } from "./chat-picture-file.js";
import { type ChatPictureCaller, resolveChatPictureTarget } from "./chat-picture-target.js";
import { type AnyAgentTool, jsonResult, readStringParam, ToolInputError } from "./common.js";

const ChatPictureToolSchema = Type.Object({
  kind: Type.Optional(
    stringEnum(["icon", "image", "initials"], {
      description:
        "icon: wear the icon named in value. image: wear the image file named in value. initials: show letters and colors, or omit letters and colors for automatic letters.",
    }),
  ),
  value: Type.Optional(
    Type.String({
      description:
        "icon: lucide:<name>, or an Iconify mdi:<name>, ph:<name> or tabler:<name>. image: the path of a PNG, JPEG or WebP file of at most 2 MB, relative to its workspace.",
    }),
  ),
  letters: Type.Optional(
    Type.String({
      description: "initials: 1 or 2 letters or digits (no signs or emoji). Omit for automatic letters.",
    }),
  ),
  color: Type.Optional(
    stringEnum([...INITIALS_COLOR_PAIR_NAMES], {
      description:
        "initials: one of the twelve named color pairs. Omit for the automatic tint, or pass background and foreground instead.",
    }),
  ),
  background: Type.Optional(
    Type.String({
      description: "initials: custom background color as #rrggbb. Must be paired with foreground.",
    }),
  ),
  foreground: Type.Optional(
    Type.String({
      description: "initials: custom letters color as #rrggbb. Must be paired with background.",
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

function readInitialsChoice(params: Record<string, unknown>): ChatPictureChoice {
  if (params.value !== undefined) {
    throw new ToolInputError("For kind initials, pass letters in letters rather than value.");
  }
  let text: string | undefined;
  if (params.letters !== undefined) {
    if (typeof params.letters !== "string") {
      throw new ToolInputError("letters must be 1 or 2 letters or digits, with no signs or emoji");
    }
    if (params.letters.trim()) {
      text = normalizeInitialsLetters(params.letters) ?? undefined;
      if (!text) {
        throw new ToolInputError("letters must be 1 or 2 letters or digits, with no signs or emoji");
      }
    }
  }
  const hasColor = params.color !== undefined;
  const hasBg = params.background !== undefined;
  const hasFg = params.foreground !== undefined;
  if ((hasColor && (hasBg || hasFg)) || hasBg !== hasFg) {
    throw new ToolInputError("Pass either color or both background and foreground.");
  }
  let color: InitialsColor | undefined;
  if (hasColor) {
    if (typeof params.color !== "string") {
      throw new ToolInputError("color must be one of the twelve named color pairs");
    }
    const name = params.color.trim().toLowerCase();
    if (name) {
      if (!isInitialsColorPairName(name)) {
        throw new ToolInputError("color must be one of the twelve named color pairs");
      }
      color = { kind: "pair", name };
    }
  } else if (hasBg && hasFg) {
    const bg = normalizeInitialsHex(params.background);
    const fg = normalizeInitialsHex(params.foreground);
    if (!bg || !fg) {
      throw new ToolInputError("background and foreground must be #rrggbb hex colors");
    }
    color = { kind: "custom", bg, fg };
  }
  const value = formatInitialsAvatarValue({ ...(text ? { text } : {}), ...(color ? { color } : {}) });
  return value ? { kind: "initials", value } : { kind: "initials" };
}

function readChoice(
  params: Record<string, unknown>,
  sessionKey: string,
  options: ChatPictureToolOptions,
): ChatPictureChoice {
  const hasInitialsFields =
    params.letters !== undefined ||
    params.color !== undefined ||
    params.background !== undefined ||
    params.foreground !== undefined;
  const kind =
    params.kind === undefined && hasInitialsFields ? "initials" : readStringParam(params, "kind", { required: true });
  if (kind === "initials") {
    return readInitialsChoice(params);
  }
  if (hasInitialsFields) {
    throw new ToolInputError("letters and colors apply only when kind is initials");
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

function describeInitialsFields(picture: SidebarChatPicture): Record<string, unknown> {
  if (picture.avatarKind !== "initials") {
    return {};
  }
  const parsed = parseInitialsAvatarValue(picture.avatarValue);
  if (!parsed) {
    return {};
  }
  return {
    ...(parsed.text ? { letters: parsed.text } : {}),
    ...(parsed.color?.kind === "pair"
      ? { color: parsed.color.name }
      : parsed.color?.kind === "custom"
        ? { background: parsed.color.bg, foreground: parsed.color.fg }
        : {}),
  };
}

/**
 * An agent's half of a chat's picture: an icon, an image from a file it can
 * read, or letters and colors, for the chat it is in or another it can see. It
 * never fetches an image from an address, and which files it may take one from
 * goes by the chat it is in, whichever chat it changes.
 */
export function createChatPictureTool(options: ChatPictureToolOptions = {}): AnyAgentTool {
  return {
    label: "Chat picture",
    name: "chat_picture",
    description:
      "Set the picture a chat wears in the operator's chat list: an icon, an image from a workspace file, or letters and colors. Without sessionKey it acts on the current chat.",
    parameters: ChatPictureToolSchema,
    execute: async (_toolCallId, rawArgs) => {
      const params = rawArgs as Record<string, unknown>;
      const sessionKey = currentChatKey(options.agentSessionKey);
      const choice = readChoice(params, sessionKey, options);
      const named = readStringParam(params, "sessionKey");
      try {
        const target = await resolveChatPictureTarget(named, { ...options, sessionKey });
        const picture = await setChatPicture(target, choice);
        return jsonResult({ ok: true, ...picture, ...describeInitialsFields(picture) });
      } catch (error) {
        throw error instanceof ChatPictureError ? new ToolInputError(error.message) : error;
      }
    },
  };
}
