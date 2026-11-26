import { useMemo, useState } from "react";
import { useTheme } from "next-themes";
import { useLocation } from "react-router-dom";
import { useOperatorIdentity } from "@/contexts/OperatorIdentityContext";
import { useProject } from "@/contexts/ProjectContext";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { buildAppContext } from "./app-context";
import type { AppContext } from "./app-frame-protocol";
import { appThemeMode } from "./app-view";

type Followed = { opened: string; picked: string | null; current: string };

/**
 * The project an open app works in. It starts as the one the app was opened in (the chat's, or the picker's when it
 * has no chat) and follows the person's project picker from then on: a change of the picked project is a switch, and
 * the app hears it. A picker that was not ready when the app opened has not switched when it settles. A new app
 * session starts again from its own project. A project's own app (A-1126-04) is pinned: it stays in its own project
 * whatever the picker says, as the runtime holds it there (`apps/permissions/project-fence.ts`, `appCallProject`), and
 * a stamp of another project would have every call after a switch refused.
 */
function useFollowedProject(opened: string, picked: string | null, pinned: boolean): string {
  const [followed, setFollowed] = useState<Followed>({ opened, picked, current: opened });
  let next = followed;
  if (followed.opened !== opened) next = { opened, picked, current: opened };
  else if (followed.picked === null && picked !== null) next = { ...followed, picked };
  else if (picked !== null && picked !== followed.picked) next = { opened, picked, current: picked };
  if (next !== followed) setFollowed(next);
  return pinned ? opened : next.current;
}

/**
 * The page context for one open app (`AppContext`), from the hooks Arc's own pages read: the project picker, the route,
 * the operator's card, the theme and the browser's language. The same value is handed back until one of them changes.
 */
export function useAppContext({
  projectId,
  chat,
  pinned = false,
}: {
  projectId: string;
  chat: string | null;
  /** A project's own app: its project never follows the picker. */
  pinned?: boolean;
}): AppContext {
  const { ready, scopeProjectId, lastProjectId } = useProject();
  const { pathname } = useLocation();
  const identity = useOperatorIdentity();
  const { resolvedTheme } = useTheme();
  // `ready` is absent from a stand-in context, which has already settled.
  const picked = ready === false ? null : scopeProjectId || lastProjectId || DEFAULT_PROJECT_ID;
  const project = useFollowedProject(projectId, picked, pinned);
  const theme = appThemeMode(resolvedTheme);
  const { contactId, displayName } = identity;
  const locale = typeof navigator === "undefined" ? undefined : navigator.languages?.[0] || navigator.language;
  // A project's own app with no chat given is not handed the chat the page is on: that chat may be another project's,
  // which the runtime refuses it, and the app would show only the refusal (A-1126-04, live check of #378).
  const routePath = pinned && !chat?.trim() ? "" : pathname;
  return useMemo(
    () => buildAppContext({ projectId: project, chat, pathname: routePath, identity: { contactId, displayName }, theme, locale }),
    [project, chat, routePath, contactId, displayName, theme, locale],
  );
}
