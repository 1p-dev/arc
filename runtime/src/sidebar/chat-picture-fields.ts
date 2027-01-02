import { normalizeInitialsAvatarValue } from "../canon/initials-avatar.js";

/** A chat's picture as its row carries it: always both fields, so a row whose picture was taken off says so. */
export type SidebarChatPicture = {
  avatarKind: "initials" | "icon" | "image";
  /** The icon's name (`lucide:flask`), the image's name under `/__avatars__/chats/`, or normalized initials JSON. Null for automatic letters. */
  avatarValue: string | null;
};

type StoredPicture = { avatarKind?: string | null; avatarValue?: string | null };

export function chatPictureFields({ avatarKind, avatarValue }: StoredPicture): SidebarChatPicture {
  if ((avatarKind === "icon" || avatarKind === "image") && avatarValue) {
    return { avatarKind, avatarValue };
  }
  const initials = avatarKind === "initials" ? normalizeInitialsAvatarValue(avatarValue) : null;
  return { avatarKind: "initials", avatarValue: initials };
}
