import { useEffect, useState } from "react";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { loadSessionIndexEntry } from "@/gateway/sessionIndexReadCache";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";

/** Where the app's project stands: still being read, settled, or one the host will not open the app for. */
export type AppProject = { status: "reading" } | { status: "ready"; projectId: string } | { status: "refused"; message: string };

const READING: AppProject = { status: "reading" };
const REFUSED_NO_ROW: AppProject = { status: "refused", message: "This chat is not in a project yet, so the app cannot open beside it." };
const REFUSED_UNREAD: AppProject = { status: "refused", message: "The chat's project could not be read, so the app was not opened." };

/**
 * The project an app opens in: the one it reaches, and the one whose chats it may open. Beside a chat,
 * or opened for one by the host (a tab's pop-out puts its chat in the window's address, outside the app's own view), it
 * is that chat's project, from the catalogue on the page's own connection. A chat with no row, or a read that fails,
 * gives no project and no app: it never falls back to the Default Project. With no chat it is the project the person
 * has selected, and the one they last had selected when they look at all of them, settled once the selection is known
 * and then kept, so a later change of the sidebar's project never opens the app again under the person's hand.
 */
export function useAppProject(chatKey: string | null): AppProject {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const { ready, scopeProjectId, lastProjectId } = useProject();
  const [settled, setSettled] = useState<string | null>(null);
  const [chatProject, setChatProject] = useState<{ key: string; project: AppProject } | null>(null);

  // `ready` is absent from a stand-in context, which has already settled.
  const candidate = ready === false ? null : scopeProjectId || lastProjectId || DEFAULT_PROJECT_ID;
  if (settled === null && candidate !== null) setSettled(candidate);

  useEffect(() => {
    if (!chatKey || status !== "connected") return;
    let cancelled = false;
    const keep = (project: AppProject) => {
      if (!cancelled) setChatProject({ key: chatKey, project });
    };
    void loadSessionIndexEntry(gateway, chatKey).then(
      (row) => keep(row?.projectId ? { status: "ready", projectId: row.projectId } : REFUSED_NO_ROW),
      () => keep(REFUSED_UNREAD),
    );
    return () => {
      cancelled = true;
    };
  }, [chatKey, gateway, status]);

  if (!chatKey) return settled === null ? READING : { status: "ready", projectId: settled };
  return chatProject?.key === chatKey ? chatProject.project : READING;
}

/**
 * A project's app's project (A-1126-04): the one in its address, whatever project the person has selected or the chat
 * it opens beside is in. A project's app is held to its own project (`permissions/project-fence.ts`), so it opens in
 * that one. `projectId` is undefined for one of Arc's own apps, and null when the address named no project id the store
 * could hold.
 */
export function appOwnProject(projectId: string | null): AppProject {
  return projectId === null ? { status: "refused", message: "There is no app with that name." } : { status: "ready", projectId };
}
