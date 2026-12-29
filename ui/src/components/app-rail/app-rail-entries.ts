import { Globe, MessageSquare, Search, Trash2 } from "lucide-react";
import type { EntryPictureSource } from "@/components/entry-picture/entry-picture";
import type { InboxBadge } from "@/components/inbox-unified/inbox-badge";
import { activeNavRoute, navPathMatches, type NavNode } from "@/components/nav/nav-tree";
import { pageIdFromSidebarNavKey } from "@/components/pages/useSidebarPages";
import { chatPathForSessionKey, parseChatRoute, sessionKeyFromChatPath } from "@/lib/chat-routes";
import { NEW_CHAT_PROJECT_ROUTE } from "@/lib/project-routes";
import type { Project } from "@/monitors/projects";
import { agentLook, chatLook, pageLook, projectLook } from "./app-rail-looks";
import { appRailEntryKey, type AppRailCount, type AppRailEntry, type AppRailGroups, type AppRailPage } from "./app-rail-types";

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
  searchTo: string;
  /** Null while projects are switched off, and until it is known which one the person is in. `current` is null under All. */
  projects: { current: RailProject | null; pinned: readonly RailProject[] } | null;
  /** Chats with something unread. Null while not known: no count is drawn then, never an old one. */
  unreadChats: { all: number; byProject: Readonly<Record<string, number>> } | null;
  /** Null with nothing waiting, and until the Inbox has been read. */
  inboxBadge: InboxBadge | null;
  /** Flows that are running, beside Flows in its section's list. */
  activeFlowRuns?: number;
  trashCount: number;
  /** The chats and agents the saved order names, as far as they are loaded. They have no built-in place. */
  chats?: readonly RailChat[];
  agents?: readonly RailAgent[];
}

const unreadCount = (value: number): AppRailCount => ({
  value,
  words: `${value} ${value === 1 ? "chat" : "chats"} with unread replies`,
});

/** The page the count of running flows stands beside. The menu's tree names that count on the section, not on the page. */
const FLOWS_PAGE_KEY = "flows";

function sectionPages(node: NavNode, activeRoute: string | null, activeFlowRuns = 0): AppRailPage[] {
  return (node.children ?? []).flatMap((child) =>
    child.to
      ? [{
          key: child.key,
          name: child.label,
          icon: child.icon,
          to: child.to,
          current: child.to === activeRoute,
          ...(child.key === FLOWS_PAGE_KEY && activeFlowRuns > 0 ? { count: { value: activeFlowRuns, words: `${activeFlowRuns} running` } } : {}),
        }]
      : [],
  );
}

/** An entry from the menu's own list of pages, so there is no second list to keep in step. */
function navEntry(node: NavNode, activeRoute: string | null, activeFlowRuns?: number): AppRailEntry {
  const pages = sectionPages(node, activeRoute, activeFlowRuns);
  const onOwnPage = node.to !== undefined && node.to === activeRoute;
  return {
    kind: "builtin",
    ref: node.key,
    name: node.label,
    look: { kind: "glyph", icon: node.icon },
    ...(node.to ? { to: node.to } : {}),
    current: onOwnPage || pages.some((page) => page.current),
    here: false,
    ...(pages.length > 0
      ? {
          section: {
            ...(node.to ? { own: { key: node.key, name: node.label, icon: node.icon, to: node.to, current: onOwnPage } } : {}),
            pages,
          },
        }
      : {}),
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
 * All, then the project the person is in when it is not pinned, then the pinned ones. A pinned project keeps its place
 * when the person is in it, so the one thing that ever moves the others is that single place opening or closing.
 */
function projectEntries(input: AppRailInput): AppRailEntry[] {
  if (!input.projects) return [];
  const { current, pinned } = input.projects;
  const all: AppRailEntry = {
    kind: "builtin",
    ref: "all",
    name: "All",
    look: { kind: "picture", source: { kind: "icon", icon: Globe }, seed: "all", fallbackIcon: Globe, iconTone: "alert" },
    current: false,
    here: current === null,
    ...(input.unreadChats ? { count: unreadCount(input.unreadChats.all) } : {}),
  };
  const entries = pinned.map((project) => projectEntry(project, input));
  if (!current || pinned.some((project) => project.id === current.id)) return [all, ...entries];
  return [all, { ...projectEntry(current, input), passing: true }, ...entries];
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

/** The rail's entries in their built-in order, each marked for where the person is. */
export function appRailGroups(input: AppRailInput): AppRailGroups {
  const { nav, ownPages, pathname, chats: railChats = [], agents = [] } = input;
  const chatEntries = railChats.map((chat) => chatEntry(chat, pathname));
  const activeRoute = activeNavRoute([...nav, ...ownPages], pathname);
  const fromNav = (key: string): AppRailEntry[] => nav.filter((node) => node.key === key).map((node) => navEntry(node, activeRoute, input.activeFlowRuns));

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
  const search: AppRailEntry = {
    kind: "builtin",
    ref: "search",
    name: "Search",
    look: { kind: "glyph", icon: Search },
    to: input.searchTo,
    current: navPathMatches(pathname, "/search"),
    here: false,
  };
  const inbox = fromNav("inbox").map((entry) => ({ ...entry, ...(input.inboxBadge ? { badge: input.inboxBadge } : {}) }));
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
    top: [chats, ...inbox, ...fromNav("dashboard"), ...fromNav("manage"), search],
    middle: [...projectEntries(input), ...ownPages.map((node) => pageEntry(node, activeRoute)), ...chatEntries, ...agents.map(agentEntry)],
    bottom: [...trash],
  };
}

/** What stands beside the rail in the phone's drawer. Null: what goes with the page the person is on. */
export type AppRailListed = "chats" | "dashboard" | "manage" | null;

/** The entry whose pages the drawer lists beside the rail (`AppRailPageList`), or null where the chat list stands there. */
export function appRailListedEntry(
  { nav, pathname, activeFlowRuns }: Pick<AppRailInput, "nav" | "pathname" | "activeFlowRuns">,
  listed: AppRailListed,
): AppRailEntry | null {
  const activeRoute = activeNavRoute(nav, pathname);
  const sections = nav.map((node) => navEntry(node, activeRoute, activeFlowRuns)).filter((entry) => entry.section);
  return sections.find((entry) => (listed ? entry.ref === listed : entry.current)) ?? null;
}

const PROJECT_LIT_SECTIONS = new Set(["dashboard", "manage"]);

/**
 * The single entry on the rail that carries the darker background at a time:
 * 1. In the phone drawer when a section ("dashboard" / "manage") is explicitly listed beside the rail: that section alone.
 * 2. On a chat after a project or All was clicked on the rail (`preferProject`): that project or All (`here`).
 * 3. On a chat (open pinned chat, another chat, or a new chat): that chat's own entry on the rail, otherwise Chats.
 * 4. On Dashboard, Manage, or their subpages: the current project or All (`here`), falling back to the section only while projects are off.
 * 5. On an entry belonging to no project (Inbox, Search, Trash, or an own page on the rail): that entry alone.
 * 6. On any other route with no entry of its own: the current project or All.
 */
export function appRailLitKey(
  groups: AppRailGroups,
  options: { listed?: string; preferProject?: boolean } = {},
): string | null {
  const { listed, preferProject = false } = options;
  const all = [...groups.top, ...groups.middle, ...groups.bottom];
  const here = all.find((entry) => entry.here);
  const current = all.find((entry) => entry.current);

  if (listed) {
    if (listed === "chats") {
      if (preferProject && here) return appRailEntryKey(here);
      const chatTarget =
        (current?.kind === "chat" ? current : null) ??
        all.find((entry) => entry.kind === "builtin" && entry.ref === "chats");
      if (chatTarget) return appRailEntryKey(chatTarget);
    } else {
      const target = all.find((entry) => entry.kind === "builtin" && entry.ref === listed);
      if (target) return appRailEntryKey(target);
    }
  }

  const onChat = current?.kind === "chat" || (current?.kind === "builtin" && current.ref === "chats");
  if (onChat) {
    if (preferProject && here) return appRailEntryKey(here);
    return appRailEntryKey(current);
  }

  if (current?.kind === "builtin" && PROJECT_LIT_SECTIONS.has(current.ref)) {
    return appRailEntryKey(here ?? current);
  }

  if (current) return appRailEntryKey(current);
  if (here) return appRailEntryKey(here);
  return null;
}
