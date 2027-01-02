import { FolderTree, MessageSquare, Trash2 } from "lucide-react";
import type { EntryPictureSource } from "@/components/entry-picture/entry-picture";
import type { InboxBadge } from "@/components/inbox-unified/inbox-badge";
import { activeNavRoute, type NavNode } from "@/components/nav/nav-tree";
import { pageIdFromSidebarNavKey } from "@/components/pages/useSidebarPages";
import { chatPathForSessionKey, parseChatRoute, sessionKeyFromChatPath } from "@/lib/chat-routes";
import { NEW_CHAT_PROJECT_ROUTE } from "@/lib/project-routes";
import type { Project } from "@/monitors/projects";
import { agentLook, chatLook, pageLook, projectLook } from "./app-rail-looks";
import { appRailEntryKey, type AppRailCount, type AppRailEntry, type AppRailGroups } from "./app-rail-types";

type RailProject = Pick<Project, "id" | "name" | "avatar">;

/** A chat somebody put on the rail, with what its row in the chat list shows. */
export interface RailChat {
  sessionKey: string;
  title: string;
  /** Its agent, which a chat nobody has named yet takes its letters from. */
  agentName?: string;
  picture: EntryPictureSource;
  unread: number;
  needsYou: boolean;
}

export type RailAgent = Parameters<typeof agentLook>[0] & { name?: string };

export interface AppRailInput {
  /** The main menu's tree, with the pages this install hides already taken out (`filterNavTree`). */
  nav: readonly NavNode[];
  /** The person's own pages that are on the menu (`sidebarPageNavNodes`). */
  ownPages: readonly NavNode[];
  pathname: string;
  chatsTo: string;
  /** Null while projects are switched off, and until it is known which one the person is in. `current` is null under All. */
  projects: { current: RailProject | null; pinned: readonly RailProject[] } | null;
  /** Chats with something unread. Null while not known: no count is drawn then, never an old one. */
  unreadChats: { all: number; byProject: Readonly<Record<string, number>> } | null;
  /** Null with nothing waiting, and until the Inbox has been read. */
  inboxBadge: InboxBadge | null;
  inboxFlash?: { flash: boolean; flashKey: number };
  trashCount: number;
  /** The chats and agents the saved order names, as far as they are loaded. They have no built-in place. */
  chats?: readonly RailChat[];
  agents?: readonly RailAgent[];
}

const unreadCount = (value: number): AppRailCount => ({
  value,
  words: `${value} ${value === 1 ? "chat" : "chats"} with unread replies`,
});

/** An entry from the menu's own list of pages, so there is no second list to keep in step. */
function navEntry(node: NavNode, activeRoute: string | null): AppRailEntry {
  return {
    kind: "builtin",
    ref: node.key,
    name: node.label,
    look: { kind: "glyph", icon: node.icon },
    ...(node.to ? { to: node.to } : {}),
    current: node.to !== undefined && node.to === activeRoute,
    here: false,
  };
}

function projectEntry(project: RailProject, input: AppRailInput): AppRailEntry {
  return {
    kind: "project",
    ref: project.id,
    name: project.name,
    look: projectLook(project),
    current: false,
    here: input.projects?.current?.id === project.id,
    ...(input.unreadChats ? { count: unreadCount(input.unreadChats.byProject[project.id] ?? 0) } : {}),
  };
}

/**
 * The fixed project entry at the top of the desktop rail: the picture of the project he is in, or the branching-folders
 * icon in the ordinary tone under all projects. Its count is his unread chats in that scope. Null with projects off.
 */
export function appRailProjectEntry(input: Pick<AppRailInput, "projects" | "unreadChats">): AppRailEntry | null {
  if (!input.projects) return null;
  const { current } = input.projects;
  const count = input.unreadChats
    ? unreadCount(current ? (input.unreadChats.byProject[current.id] ?? 0) : input.unreadChats.all)
    : undefined;
  if (current) {
    return {
      kind: "builtin",
      ref: "project",
      name: current.name,
      look: projectLook(current),
      current: false,
      here: true,
      ...(count ? { count } : {}),
    };
  }
  return {
    kind: "builtin",
    ref: "project",
    name: "All projects",
    look: { kind: "picture", source: { kind: "icon", icon: FolderTree }, seed: "all", fallbackIcon: FolderTree, iconTone: "text" },
    current: false,
    here: true,
    ...(count ? { count } : {}),
  };
}

function projectEntries(input: AppRailInput): AppRailEntry[] {
  if (!input.projects) return [];
  return input.projects.pinned.map((project) => projectEntry(project, input));
}

function pageEntry(node: NavNode, activeRoute: string | null): AppRailEntry {
  const id = pageIdFromSidebarNavKey(node.key) ?? node.key;
  return {
    kind: "page",
    ref: id,
    name: node.label,
    look: pageLook(id),
    to: node.to,
    current: node.to === activeRoute,
    here: false,
  };
}

/** The chat that is open. Its key can be spelled otherwise in the address than in the saved order, which keeps small letters. */
const openChatKey = (pathname: string) => sessionKeyFromChatPath(pathname)?.toLowerCase();

function chatEntry(chat: RailChat, pathname: string): AppRailEntry {
  return {
    kind: "chat",
    ref: chat.sessionKey,
    name: chat.title,
    look: chatLook(chat),
    to: chatPathForSessionKey(chat.sessionKey),
    current: openChatKey(pathname) === chat.sessionKey.toLowerCase(),
    here: false,
    count: { value: chat.unread, words: `${chat.unread} unread ${chat.unread === 1 ? "reply" : "replies"}` },
    ...(chat.needsYou ? { needsYou: true as const } : {}),
  };
}

/** It has no page: a press sets the chat list to that agent, which is the list's to do. */
function agentEntry(agent: RailAgent): AppRailEntry {
  return { kind: "agent", ref: agent.id, name: agent.name || agent.id, look: agentLook(agent), current: false, here: false };
}

function chatsUnread({ projects, unreadChats }: AppRailInput): number {
  if (!unreadChats) return 0;
  return projects?.current ? unreadChats.byProject[projects.current.id] ?? 0 : unreadChats.all;
}

/** The rail's entries in their built-in two-zone order, each marked for where the person is. */
export function appRailGroups(input: AppRailInput): AppRailGroups {
  const { nav, ownPages, pathname, chats: railChats = [], agents = [] } = input;
  const chatEntries = railChats.map((chat) => chatEntry(chat, pathname));
  const activeRoute = activeNavRoute([...nav, ...ownPages], pathname);
  const fromNav = (key: string): AppRailEntry[] =>
    nav.filter((node) => node.key === key).map((node) => navEntry(node, activeRoute));

  const chats: AppRailEntry = {
    kind: "builtin",
    ref: "chats",
    name: "Chats",
    look: { kind: "glyph", icon: MessageSquare },
    to: input.chatsTo,
    // The open chat fills its own entry where it has one, since only one page is open.
    current: (parseChatRoute(pathname).kind !== "outside" || pathname === NEW_CHAT_PROJECT_ROUTE) && !chatEntries.some((entry) => entry.current),
    here: false,
    count: unreadCount(chatsUnread(input)),
  };
  const inbox = fromNav("inbox").map((entry) => ({
    ...entry,
    ...(input.inboxBadge ? { badge: input.inboxBadge } : {}),
    ...(input.inboxFlash?.flash ? { flash: true, flashKey: input.inboxFlash.flashKey } : {}),
  }));
  const trash: AppRailEntry[] = input.trashCount > 0
    ? [{
        kind: "builtin",
        ref: "trash",
        name: "Trash",
        look: { kind: "glyph", icon: Trash2 },
        to: "/trash",
        current: pathname === "/trash",
        here: false,
        count: { value: input.trashCount, words: `${input.trashCount} ${input.trashCount === 1 ? "chat" : "chats"}` },
      }]
    : [];

  return {
    top: [chats, ...inbox, ...projectEntries(input), ...ownPages.map((node) => pageEntry(node, activeRoute)), ...chatEntries, ...agents.map(agentEntry)],
    bottom: [...fromNav("dashboard"), ...trash],
  };
}

/**
 * On the Dashboard route, light Dashboard itself rather than the project entry, on both desktop and phone. Kept in one
 * place so the choice stays explicit.
 */
const DASHBOARD_LIGHTS_PROJECT = false;

/**
 * The single entry on the rail that carries the chosen highlight at a time:
 * 1. While a panel or sheet stands open (`activePanel`): that panel's own icon alone.
 * 2. On a chat (open pinned chat, another chat, or a new chat): that chat's own entry on the rail, otherwise Chats.
 * 3. On Dashboard: Dashboard itself (governed by `DASHBOARD_LIGHTS_PROJECT`, false).
 * 4. On an entry belonging to no project (Inbox, Trash, or an own page on the rail): that entry alone.
 * 5. On any other route with no entry of its own (Settings/account pages, subpages): the project entry, or nothing while projects are off.
 */
export function appRailLitKey(
  groups: AppRailGroups,
  options: { project?: AppRailEntry | null; activePanel?: string | null } = {},
): string | null {
  const { project = null, activePanel = null } = options;
  if (activePanel) {
    if (activePanel === "projects") return project ? appRailEntryKey(project) : null;
    if (activePanel === "settings") return "builtin:settings";
    if (activePanel === "account") return "builtin:account";
    return null;
  }
  const all = [...(project ? [project] : []), ...groups.top, ...groups.bottom];
  const here = all.find((entry) => entry.here);
  const current = all.find((entry) => entry.current);

  const onChat = current?.kind === "chat" || (current?.kind === "builtin" && current.ref === "chats");
  if (onChat) {
    return appRailEntryKey(current);
  }

  if (DASHBOARD_LIGHTS_PROJECT && current?.kind === "builtin" && current.ref === "dashboard") {
    return appRailEntryKey(here ?? current);
  }

  if (current) return appRailEntryKey(current);
  if (here) return appRailEntryKey(here);
  return null;
}
