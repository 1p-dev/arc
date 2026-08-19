import { useEffect, useRef } from "react";

import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { loadSessionIndexEntry } from "@/gateway/sessionIndexReadCache";

/** Moves the header selection to the project a freshly opened chat belongs to.
 *
 *  Without this, a chat reached by any route other than the sidebar -- a shared
 *  link, a search hit, a bookmark -- opens inside whichever project happened to
 *  be selected. The transcript is one project's, the header names another, and
 *  the surrounding sidebar lists chats the open one is not among. Nothing on
 *  screen says which project the conversation is actually in (#317).
 *
 *  Adoption happens once per opened chat, not once per render and not on later
 *  updates to that chat: a switch the operator makes by hand while reading must
 *  stick, so the key that has already been adopted is never revisited. The
 *  project id rides the shared session-index read cache, so a chat whose row is
 *  already loaded costs no request at all.
 */
export function useAdoptChatProject(sessionKey: string | null): void {
  const gateway = useGateway();
  const {
    enabled,
    allProjects,
    loading,
    projects,
    selectedProjectId,
    setSelectedProjectId,
  } = useProject();
  const adoptedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled || allProjects || loading || !sessionKey) return;
    if (adoptedRef.current === sessionKey) return;
    // The catalogue decides whether the chat's project is one we can select, so
    // wait for it rather than adopting against an empty list.
    if (projects.length === 0) return;

    let cancelled = false;
    void loadSessionIndexEntry(gateway, sessionKey)
      .then((entry) => {
        if (cancelled) return;
        // One attempt per opened chat, whatever the row turned out to hold.
        adoptedRef.current = sessionKey;
        const projectId = entry?.projectId;
        if (!projectId || projectId === selectedProjectId) return;
        // A project that was deleted, or that this operator cannot see, leaves
        // the current selection alone rather than emptying the header.
        if (!projects.some((project) => project.id === projectId)) return;
        setSelectedProjectId(projectId);
      })
      // A chat with no index row must still open. Failing to adopt is a worse
      // header, never a broken page.
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [
    enabled,
    allProjects,
    gateway,
    loading,
    projects,
    selectedProjectId,
    sessionKey,
    setSelectedProjectId,
  ]);
}
