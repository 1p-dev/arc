import { useEffect, useRef, useSyncExternalStore } from "react";

import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { loadSessionIndexEntry } from "@/gateway/sessionIndexReadCache";
import {
  beginChatProjectAdoptionRead,
  clearChatProjectAdoptionPress,
  getChatProjectAdoptionPress,
  getChatProjectAdoptionState,
  runChatProjectAdoption,
  subscribeChatProjectAdoption,
} from "@/lib/chat-project-adoption";
import { useSidebarProjectScope } from "@/lib/sidebar-project-scope";

/** Moves the header and sidebar project scope to an opened chat's project.
 *
 *  Without this, a chat reached by any route other than the sidebar -- a shared
 *  link, a search hit, a bookmark -- opens inside whichever project happened to
 *  be selected. The transcript is one project's, the header names another, and
 *  the surrounding sidebar lists chats the open one is not among. Nothing on
 *  screen says which project the conversation is actually in (#317).
 *
 *  Whichever the operator pressed last decides:
 *  - Opening a chat while All projects is active leaves the scope on All and
 *    marks the open chat as settled, so choosing a concrete project afterwards
 *    is never overruled by the chat that stayed open.
 *  - A manual project or All choice made while an adoption read (or deferred
 *    chat navigation) is in flight wins over the earlier chat press.
 *  - Every explicit press on a chat (on the app rail or in the chat list)
 *    brings a single-project list back to that chat's project, even when that
 *    chat is already open; if the list shows all projects, it stays on all.
 */
export function useAdoptChatProject(sessionKey: string | null): void {
  const gateway = useGateway();
  const {
    enabled,
    allProjects,
    loading,
    projects,
    lastProjectId,
    setSelectedProjectId,
  } = useProject();
  const sidebarProjectScope = useSidebarProjectScope();
  const chatPress = useSyncExternalStore(
    subscribeChatProjectAdoption,
    getChatProjectAdoptionPress,
    getChatProjectAdoptionPress,
  );
  const adoptedRef = useRef<string | null>(null);
  const handledPressSeqRef = useRef(0);
  const lastProjectIdRef = useRef(lastProjectId);
  lastProjectIdRef.current = lastProjectId;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;

  useEffect(() => {
    if (!sessionKey) {
      adoptedRef.current = null;
      return;
    }

    const normalisedKey = sessionKey.toLowerCase();
    const { chatPress, projectChoiceSeq } = getChatProjectAdoptionState();
    const matchingPress =
      chatPress && chatPress.sessionKey === normalisedKey ? chatPress : null;
    const hasFreshPress =
      matchingPress !== null && matchingPress.seq > handledPressSeqRef.current;

    // A manual project or All choice made after the chat press always wins.
    if (matchingPress && matchingPress.seq < projectChoiceSeq) {
      adoptedRef.current = sessionKey;
      handledPressSeqRef.current = Math.max(
        handledPressSeqRef.current,
        matchingPress.seq,
      );
      clearChatProjectAdoptionPress(matchingPress.seq);
      return;
    }

    // Under All projects (or when a rail/list chat press lands while the list
    // shows all projects), keep All and record this open chat as settled so
    // switching to a concrete project later never wakes a stale adoption.
    if (!enabled || allProjects || (hasFreshPress && sidebarProjectScope === "all")) {
      if (enabled) {
        adoptedRef.current = sessionKey;
        if (matchingPress) {
          handledPressSeqRef.current = Math.max(
            handledPressSeqRef.current,
            matchingPress.seq,
          );
          clearChatProjectAdoptionPress(matchingPress.seq);
        }
      }
      return;
    }

    if (loading) return;
    // The catalogue decides whether the chat's project is one we can select, so
    // wait for it rather than adopting against an empty list.
    if (projects.length === 0) return;
    if (adoptedRef.current === sessionKey && !hasFreshPress) return;

    const choiceSeqAtStart = projectChoiceSeq;
    const pressSeqAtStart = matchingPress?.seq ?? 0;
    const endRead = beginChatProjectAdoptionRead();
    let cancelled = false;
    void loadSessionIndexEntry(gateway, sessionKey)
      .then((entry) => {
        endRead();
        if (cancelled) return;
        // One attempt per opened chat (or explicit re-press), whatever the row turned out to hold.
        adoptedRef.current = sessionKey;
        if (pressSeqAtStart > 0) {
          handledPressSeqRef.current = Math.max(
            handledPressSeqRef.current,
            pressSeqAtStart,
          );
          clearChatProjectAdoptionPress(pressSeqAtStart);
        }
        if (getChatProjectAdoptionState().projectChoiceSeq !== choiceSeqAtStart) {
          return;
        }
        const projectId = entry?.projectId;
        if (!projectId || projectId === lastProjectIdRef.current) return;
        // A project that was deleted, or that this operator cannot see, leaves
        // the current selection alone rather than emptying the header.
        if (!projectsRef.current.some((project) => project.id === projectId)) {
          return;
        }
        runChatProjectAdoption(() => setSelectedProjectId(projectId));
      })
      // A chat with no index row must still open. Failing to adopt is a worse
      // header, never a broken page.
      .catch(() => {
        endRead();
      });

    return () => {
      cancelled = true;
      endRead();
    };
  }, [
    enabled,
    allProjects,
    sidebarProjectScope,
    gateway,
    loading,
    projects.length,
    sessionKey,
    chatPress,
    setSelectedProjectId,
  ]);
}
