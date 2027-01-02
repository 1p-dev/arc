import type { LucideIcon } from "lucide-react";
import type { EntryPictureIconTone } from "@/components/entry-picture/EntryPicture";
import type { EntryPictureSource } from "@/components/entry-picture/entry-picture";
import type { InboxBadge } from "@/components/inbox-unified/inbox-badge";

/**
 * The app rail: the strip at the far left of the app that holds its pages, the projects and whatever else is put
 * there. ("Ribbon" in this code base is the band the working animation draws behind the message box.)
 *
 * Its entries are plain data. What they lead to and what a press does belong to whoever draws the rail.
 */
export type AppRailEntryKind = "builtin" | "project" | "page" | "chat" | "agent";

/** The two zones of the app rail, separated by empty room with no divider. */
export type AppRailZone = "top" | "bottom";

/** What names an entry, here and in the saved order. */
export interface AppRailEntryId {
  kind: AppRailEntryKind;
  /** The built-in's name, the project's id, the page's id, the chat's key or the agent's id. */
  ref: string;
}

export type AppRailLook =
  /** A page's icon, on the same quiet tile as every other icon on the rail. */
  | { kind: "glyph"; icon: LucideIcon }
  | {
      kind: "picture";
      source: EntryPictureSource;
      seed: string;
      /** What letters are taken from, where that is not the entry's name. */
      lettersFrom?: string;
      fallbackIcon: LucideIcon;
      iconTone?: EntryPictureIconTone;
      shape?: "square" | "round";
    };

export interface AppRailCount {
  value: number;
  /** The count as a screen reader says it, after the name: "3 chats with unread replies". */
  words: string;
}

export interface AppRailEntry extends AppRailEntryId {
  name: string;
  look: AppRailLook;
  /** Its address, where it has one: the entry is then a link. */
  to?: string;
  /** The page the person is on (semantic route state; visual highlighting follows `lit`). */
  current: boolean;
  /** The project the person is in, or All when they are in none (semantic scope state; visual highlighting follows `lit`). */
  here: boolean;
  /** Whether this entry carries the rail's single chosen highlight. Computed by `appRailLitKey` when drawn in `AppRail`. */
  lit?: boolean;
  count?: AppRailCount;
  /** The Inbox's, in place of a count: its number, colour and words are worked out in `inbox-badge.ts`, not here. */
  badge?: InboxBadge;
  /** Arrival flash for the Inbox entry: shakes the icon and rings it three times when `flashKey` changes. */
  flash?: boolean;
  flashKey?: number;
  /** A chat that waits for the person: the chat list's mark, in place of the count. */
  needsYou?: true;
}

export interface AppRailGroups {
  /** Top zone: Chats, Inbox, added entries (above the plus). */
  top: AppRailEntry[];
  /** Bottom zone: movable entries (Dashboard by default) above Settings, followed by fixed Trash while non-empty. */
  bottom: AppRailEntry[];
}

/** The desktop strip, or the left edge of the phone's drawer: larger there, and with no small menus. */
export type AppRailPresentation = "desktop" | "drawer";

export function appRailEntryKey(entry: AppRailEntryId): string {
  return `${entry.kind}:${entry.ref}`;
}
