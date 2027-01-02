import { DEFAULT_DASHBOARD_PAGE_ID, type AppPage } from "@/components/pages/page-types";
import type { Project } from "@/monitors/projects";
import { agentLook, pageLook, projectLook } from "./app-rail-looks";
import { canRemoveEntry, orderAppRail, type SavedRailEntry } from "./app-rail-order";
import { appRailEntryKey, type AppRailEntryId, type AppRailGroups, type AppRailLook } from "./app-rail-types";

/** Something the plus can put on the rail. */
export interface AppRailOffer extends AppRailEntryId {
  name: string;
  look: AppRailLook;
}

export interface AppRailOffers {
  projects: AppRailOffer[];
  pages: AppRailOffer[];
  agents: AppRailOffer[];
  /** The chat that is open. Its row in the plus has a plain icon, so no picture is read for it before it is added. */
  chat: Omit<AppRailOffer, "look"> | null;
}

export interface AppRailOffersInput {
  /** The rail's entries in their built-in order, before the saved one is laid over them (`appRailGroups`). */
  groups: AppRailGroups;
  saved: readonly SavedRailEntry[];
  /** Null while projects are switched off. */
  projects: readonly Pick<Project, "id" | "name" | "avatar">[] | null;
  /** Every page there is, on the menu or not. */
  pages: readonly Pick<AppPage, "id" | "title" | "onMenu">[];
  agents: readonly { id: string; name?: string; identity?: { avatarUrl?: string } | null }[];
  openChat: { sessionKey: string; title: string } | null;
}

/** A chat's key and an agent's id are kept in small letters by the runtime, whatever spelling the page holds. */
const lookupKey = (entry: AppRailEntryId) => appRailEntryKey(entry).toLowerCase();

/**
 * What the plus has to offer: everything that is not on the rail. Dashboard, if taken off, comes first in the pages
 * list so it can be put back (it returns to the bottom zone). Retired Search, All and Manage are never offered.
 */
export function appRailOffers({ groups, saved, projects, pages, agents, openChat }: AppRailOffersInput): AppRailOffers {
  const shown = orderAppRail(groups, saved);
  const taken = new Set([...shown.top, ...shown.bottom].map(lookupKey));
  // A saved entry the page has not loaded yet (or a page scoped to another project) is on the rail all the same.
  for (const line of saved) if (!line.hidden && line.kind !== "builtin") taken.add(lookupKey(line));
  const free = (offer: AppRailEntryId) => !taken.has(lookupKey(offer));

  const takenOffBuiltIns: AppRailOffer[] = [...groups.top, ...groups.bottom]
    .filter((entry) => entry.kind === "builtin" && canRemoveEntry(entry))
    .map(({ kind, ref, name, look }) => ({ kind, ref, name, look }))
    .filter(free);

  const chat: AppRailOffers["chat"] = openChat ? { kind: "chat", ref: openChat.sessionKey, name: openChat.title } : null;

  return {
    projects: (projects ?? [])
      .map((project): AppRailOffer => ({ kind: "project", ref: project.id, name: project.name, look: projectLook(project) }))
      .filter(free),
    pages: [
      ...takenOffBuiltIns,
      // Offer every non-dashboard page that is not already on the ribbon, even if `onMenu` is true from before the ribbon.
      ...pages
        .filter((page) => page.id !== DEFAULT_DASHBOARD_PAGE_ID)
        .map((page): AppRailOffer => ({ kind: "page", ref: page.id, name: page.title, look: pageLook(page.id) }))
        .filter(free),
    ],
    agents: agents
      .map((agent): AppRailOffer => ({ kind: "agent", ref: agent.id, name: agent.name || agent.id, look: agentLook(agent) }))
      .filter(free),
    chat: chat && free(chat) ? chat : null,
  };
}
