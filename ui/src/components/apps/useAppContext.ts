import { useMemo, useState } from "react";
import { useTheme } from "next-themes";
import { useLocation } from "react-router-dom";
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
import { useProject } from "@/contexts/ProjectContext";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { buildAppContext } from "./app-context";
import type { AppContext } from "./app-frame-protocol";
import { appThemeMode } from "./app-view";

type PickedScope = { projectId: string; allProjects: boolean };
type Followed = {
  opened: string;
  picked: PickedScope | null;
  current: PickedScope;
};

function sameScope(a: PickedScope | null, b: PickedScope | null): boolean {
  if (a === b) return true;
  return a !== null && b !== null && a.projectId === b.projectId && a.allProjects === b.allProjects;
}

/**
 * The project scope an open app works in. It starts as the one the app was opened in (the chat's, or the picker's when
 * it has no chat — including `allProjects` when the shell is on All projects) and follows the person's project picker
 * from then on: a change between projects or into/out of All projects is a switch, and the app hears it. A picker that
 * was not ready when the app opened settles without treating that as a switch, inheriting `allProjects` if it opened
 * bare. A new app session starts again from its own project. A project's own app (A-1126-04) or a pretend project
 * (D-1127) is pinned to its concrete project and never enters All projects.
 */
function useFollowedScope(
  opened: string,
  initialAllProjects: boolean,
  picked: PickedScope | null,
  pinned: boolean,
  pretend: boolean,
  siteWide: boolean,
): PickedScope {
  const startAll = siteWide || (!pinned && !pretend && initialAllProjects);
  const [followed, setFollowed] = useState<Followed>({
    opened,
    picked,
    current: { projectId: opened, allProjects: startAll },
  });
  let next = followed;
  if (followed.opened !== opened) {
    next = { opened, picked, current: { projectId: opened, allProjects: startAll } };
  } else if (followed.picked === null && picked !== null) {
    next = { opened, picked, current: { projectId: followed.current.projectId, allProjects: startAll } };
  } else if (picked !== null && !sameScope(picked, followed.picked)) {
    next = { opened, picked, current: picked };
  }
  if (next !== followed) setFollowed(next);
  // Whole-site items always see every project and ignore both project and pretend pins (04-project-or-whole-site.md).
  if (siteWide) return { projectId: picked?.projectId ?? opened, allProjects: true };
  if (pinned || pretend) return { projectId: opened, allProjects: false };
  return next.current;
}

/**
 * The page context for one open app (`AppContext`), from the hooks Arc's own pages read: the project picker (concrete
 * project or All projects), the project's name, the route, the operator's card, the theme and the browser's language.
 * The same value is handed back until one of them changes.
 */
export function useAppContext({
  projectId,
  chat,
  pinned = false,
  pretend = false,
  allowAllProjects = false,
  siteWide = false,
}: {
  projectId: string;
  chat: string | null;
  /** A project's own app: its project never follows the picker. */
  pinned?: boolean;
  /** Opened in a pretend project (D-1127): never enters All projects while on its pretend project. */
  pretend?: boolean;
  /** Opened bare / from Dashboard: inherit `allProjects` from the shell even when `chat` is supplied for arc tabs. */
  allowAllProjects?: boolean;
  /** Whole-site configurable page item: always `allProjects: true` and ignores `pinned` and `pretend`. */
  siteWide?: boolean;
}): AppContext {
  const { ready, scopeProjectId, lastProjectId, allProjects, projects } = useProject();
  const { pathname } = useLocation();
  const identity = useOperatorIdentity();
  const { resolvedTheme } = useTheme();
  // `ready` and `allProjects` may be absent from stand-in contexts in unit tests.
  const pickedProject = ready === false ? null : scopeProjectId || lastProjectId || DEFAULT_PROJECT_ID;
  const pickedAll = ready === false ? false : allProjects === true;
  const picked: PickedScope | null = pickedProject === null ? null : { projectId: pickedProject, allProjects: pickedAll };
  const initialAll = pickedAll && (!chat?.trim() || allowAllProjects);
  const followed = useFollowedScope(projectId, initialAll, picked, pinned, pretend, siteWide);
  const projectList = Array.isArray(projects) ? projects : [];
  const projectName = followed.allProjects ? null : (projectList.find((entry) => entry.id === followed.projectId)?.name ?? null);
  const theme = appThemeMode(resolvedTheme);
  const { contactId, displayName } = identity;
  const locale = typeof navigator === "undefined" ? undefined : navigator.languages?.[0] || navigator.language;
  // A project's own app with no chat given is not handed the chat the page is on: that chat may be another project's,
  // which the runtime refuses it, and the app would show only the refusal (A-1126-04, live check of #378).
  const routePath = pinned && !siteWide && !chat?.trim() ? "" : pathname;
  return useMemo(
    () =>
      buildAppContext({
        projectId: followed.projectId,
        allProjects: followed.allProjects,
        projectName,
        chat,
        pathname: routePath,
        identity: { contactId, displayName },
        theme,
        locale,
      }),
    [followed.projectId, followed.allProjects, projectName, chat, routePath, contactId, displayName, theme, locale],
  );
}
