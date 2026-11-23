import { useEffect, useState } from "react";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { loadSessionIndexEntry } from "@/gateway/sessionIndexReadCache";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";

/**
 * The project an app opens in: the one it reaches, and the one whose chats it may open. Beside a
 * chat, or opened for one (`?chat=<key>`), it is that chat's project, from the catalogue on the page's own connection;
 * otherwise the project the person has selected, and the default project when they look at all of them. Null while
 * the chat's row is read, so the app never opens in the wrong project first.
 */
export function useAppProject(chatKey: string | null): string | null {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const { scopeProjectId, lastProjectId } = useProject();
  const fallback = scopeProjectId ?? lastProjectId ?? DEFAULT_PROJECT_ID;
  const [chatProject, setChatProject] = useState<{ key: string; projectId: string } | null>(null);

  useEffect(() => {
    if (!chatKey || status !== "connected") return;
    let cancelled = false;
    void loadSessionIndexEntry(gateway, chatKey).then(
      (row) => {
        if (!cancelled) setChatProject({ key: chatKey, projectId: row?.projectId || DEFAULT_PROJECT_ID });
      },
      () => {
        if (!cancelled) setChatProject({ key: chatKey, projectId: DEFAULT_PROJECT_ID });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [chatKey, gateway, status]);

  if (!chatKey) return fallback || DEFAULT_PROJECT_ID;
  return chatProject?.key === chatKey ? chatProject.projectId : null;
}
