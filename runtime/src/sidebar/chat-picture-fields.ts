/** A chat's picture as its row carries it: always both fields, so a row whose picture was taken off says so. */
export type SidebarChatPicture = {
  avatarKind: "initials" | "icon" | "image";
  /** The icon's name (`lucide:flask`), or the image's name under `/__avatars__/chats/`. Null for letters. */
  avatarValue: string | null;
};

type StoredPicture = { avatarKind?: string | null; avatarValue?: string | null };

export function chatPictureFields({ avatarKind, avatarValue }: StoredPicture): SidebarChatPicture {
  return (avatarKind === "icon" || avatarKind === "image") && avatarValue
    ? { avatarKind, avatarValue }
    : { avatarKind: "initials", avatarValue: null };
}
