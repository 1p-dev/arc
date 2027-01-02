/** A chat's own picture as its row draws it. `chat-picture-save.ts` changes it. */
import type { EntryPictureSource } from "@/components/entry-picture/entry-picture";
import { NEW_CHAT_TITLE } from "@/components/session-helpers";
import { normalizeInitialsAvatarValue } from "@/lib/initials-avatar";
import { getChatPictureImageUrl } from "@/lib/project-avatar";
import type { TaggedSessionRow } from "@/monitors/hooks";
import type { ProjectAvatar } from "@/monitors/projects";

type StoredPicture = Pick<TaggedSessionRow, "avatarKind" | "avatarValue">;

/** Letters until a picture is chosen. */
export function chatPicture({ avatarKind, avatarValue }: StoredPicture): EntryPictureSource {
  if (avatarKind === "image" && avatarValue) return { kind: "image", src: getChatPictureImageUrl(avatarValue) };
  if (avatarKind === "icon" && avatarValue) return { kind: "icon-ref", value: avatarValue };
  const initials = avatarKind === "initials" ? normalizeInitialsAvatarValue(avatarValue) : null;
  return initials ? { kind: "letters", value: initials } : { kind: "letters" };
}

/** Stored picture as the shared Name and picture editor reads it. */
export function chatAvatarValue({ avatarKind, avatarValue }: StoredPicture): ProjectAvatar {
  if ((avatarKind === "icon" || avatarKind === "image") && avatarValue) return { kind: avatarKind, value: avatarValue };
  const initials = avatarKind === "initials" ? normalizeInitialsAvatarValue(avatarValue) : null;
  return initials ? { kind: "initials", value: initials } : { kind: "initials" };
}

/** What a chat's letters are taken from: a chat nobody has named yet would be "NC" in every row. */
export function chatLettersName(title: string, agentName: string | undefined): string {
  return title === NEW_CHAT_TITLE && agentName ? agentName : title;
}

/** What `ChatRowBody` shows of a chat from its row, the same in every place that draws one. */
export function chatRowContent(row: Pick<TaggedSessionRow, "lastReply" | "updatedAt" | "agentCount"> & StoredPicture) {
  return { picture: chatPicture(row), lastReply: row.lastReply, at: row.updatedAt, agentCount: row.agentCount };
}

/** Gateway capability advertised only by runtimes that persist chat letters and colours. */
export const CHAT_AVATAR_INITIALS_CAPABILITY = "chat.avatar.initials";

export function supportsChatInitials(features: { methods?: readonly string[]; capabilities?: readonly string[] } | null | undefined): boolean {
  return Boolean(features?.capabilities?.includes(CHAT_AVATAR_INITIALS_CAPABILITY) && features?.methods?.includes("sidebar.chats.set_picture"));
}
