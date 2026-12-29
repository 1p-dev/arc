/** A chat's own picture as its row draws it. `chat-picture-save.ts` changes it. */
import type { EntryPictureSource } from "@/components/entry-picture/entry-picture";
import { NEW_CHAT_TITLE } from "@/components/session-helpers";
import { getChatPictureImageUrl } from "@/lib/project-avatar";
import type { TaggedSessionRow } from "@/monitors/hooks";

type StoredPicture = Pick<TaggedSessionRow, "avatarKind" | "avatarValue">;

/** Letters until a picture is chosen. */
export function chatPicture({ avatarKind, avatarValue }: StoredPicture): EntryPictureSource {
  if (avatarKind === "image" && avatarValue) return { kind: "image", src: getChatPictureImageUrl(avatarValue) };
  if (avatarKind === "icon" && avatarValue) return { kind: "icon-ref", value: avatarValue };
  return { kind: "letters" };
}

/** What a chat's letters are taken from: a chat nobody has named yet would be "NC" in every row. */
export function chatLettersName(title: string, agentName: string | undefined): string {
  return title === NEW_CHAT_TITLE && agentName ? agentName : title;
}

/** What `ChatRowBody` shows of a chat from its row, the same in every place that draws one. */
export function chatRowContent(row: Pick<TaggedSessionRow, "lastReply" | "updatedAt" | "agentCount"> & StoredPicture) {
  return { picture: chatPicture(row), lastReply: row.lastReply, at: row.updatedAt, agentCount: row.agentCount };
}
