import type { LucideIcon } from "lucide-react";
import { PLAYER_ONE_MARK_DATA_URI } from "@/lib/player-one-mark";
import { getProjectAvatarImageUrl, getProjectInitials } from "@/lib/project-avatar";
import { DEFAULT_PROJECT_ID, type Project } from "@/monitors/projects";
import { DEFAULT_PROJECT_ICON_NAME } from "@/components/projects/project-icons";

/**
 * What an entry's picture is drawn from: the same three kinds a project's picture has.
 *
 * - `image`: an address the page can load. `fit: "contain"` is for a mark that must not be cropped.
 * - `icon`: an icon the caller already holds, such as a page's.
 * - `icon-ref`: a stored icon name, as a project's picture keeps it (`lucide:flask`, `mdi:rocket`).
 * - `letters`: one or two letters of the entry's name on its steady tint.
 */
export type EntryPictureSource =
  | { kind: "image"; src: string; fit?: "cover" | "contain" }
  | { kind: "icon"; icon: LucideIcon }
  | { kind: "icon-ref"; value: string }
  | { kind: "letters"; value?: string };

const ONLY_LETTERS_AND_DIGITS = /^[\p{L}\p{N}]+$/u;
const NEITHER_LETTER_DIGIT_NOR_SPACE = /[^\p{L}\p{N}\s]+/gu;

/**
 * The letters of a name, by the rule projects use (`getProjectInitials`), or null when it has none to give.
 *
 * That rule takes characters as they stand, so a word opening with a bracket gives the bracket and one opening with an
 * emoji gives half of it. Only then is the name read again without its signs, so an ordinary name has the same letters
 * here as everywhere else.
 */
export function entryLetters(name: string): string | null {
  for (const text of [name, name.replace(NEITHER_LETTER_DIGIT_NOR_SPACE, "")]) {
    const letters = getProjectInitials(text);
    if (ONLY_LETTERS_AND_DIGITS.test(letters)) return letters;
  }
  return null;
}

/** A project's picture, by `ProjectAvatar`'s rules: with none chosen, the Default Project wears the Player One mark and the others the project icon. */
export function projectPicture(project: Pick<Project, "id" | "avatar">): EntryPictureSource {
  const avatar = project.avatar ?? { kind: "default" as const };
  switch (avatar.kind) {
    case "image": {
      const src = getProjectAvatarImageUrl({ id: project.id, avatar });
      return src ? { kind: "image", src } : { kind: "letters" };
    }
    case "icon":
      return { kind: "icon-ref", value: avatar.value };
    case "initials":
      return avatar.value ? { kind: "letters", value: avatar.value } : { kind: "letters" };
    default:
      return project.id === DEFAULT_PROJECT_ID
        ? { kind: "image", src: PLAYER_ONE_MARK_DATA_URI, fit: "contain" }
        : { kind: "icon-ref", value: `lucide:${DEFAULT_PROJECT_ICON_NAME}` };
  }
}
