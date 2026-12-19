import { useEffect, useState } from "react";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { useAppProject } from "./useAppProject";

/** Live arc, the app that shows an arc: opened bare, it opens on the arc the runtime names for the selected project. */
export const ARC_LIVE_APP_NAME = "arc-live";

/** The longest chat key taken from the answer; anything longer is no chat key. */
const CHAT_KEY_MAX = 512;

/**
 * Which arc a bare Live arc opens on for the selected project, as the runtime decides it (`arc.target`, D-1127). Not
 * settled while the project or the answer is still being read. `pretend` says the project shows a pretend arc, and
 * `chat` is the chat to open it from (null when there is none): the project's own newest chat when it is pretend, else the
 * newest arc that is not a pretend one. `failed` is an answer the page could not read,
 * and `notSetUp` says the pretend setting was dropped at boot: either way the page opens nothing, never the arc that
 * wrote to the journal last, which may be the real one.
 */
export type ArcTargetState = { settled: boolean; failed: boolean; notSetUp: boolean; pretend: boolean; chat: string | null };

const WAITING: ArcTargetState = { settled: false, failed: false, notSetUp: false, pretend: false, chat: null };
const FAILED: ArcTargetState = { settled: true, failed: true, notSetUp: false, pretend: false, chat: null };

function targetOf(payload: unknown): ArcTargetState {
  const answer = payload as { ok?: unknown; pretend?: unknown; chat?: unknown; notSetUp?: unknown } | null | undefined;
  if (!answer || answer.ok !== true || typeof answer.pretend !== "boolean") return FAILED;
  const chat = typeof answer.chat === "string" && answer.chat.trim() && answer.chat.length <= CHAT_KEY_MAX ? answer.chat : null;
  return { settled: true, failed: false, notSetUp: answer.notSetUp === true, pretend: answer.pretend, chat };
}

/**
 * Asks the runtime which arc the selected project opens on, once the project is known (`useProject`). On All
 * projects no one project is selected, and the one last selected may be a pretend one: it asks for the Default Project
 * instead, so the answer is the newest real arc and never a pretend project's own. Re-queries if the selected project
 * or All-projects toggle changes while mounted.
 */
export function useArcTarget(enabled = true): ArcTargetState {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const { ready, scopeProjectId, lastProjectId, allProjects } = useProject();
  const project = useAppProject(null);
  const [resolved, setResolved] = useState<{ projectId: string | null; target: ArcTargetState }>({
    projectId: null,
    target: WAITING,
  });

  const liveProjectId =
    ready === false
      ? null
      : allProjects === true
        ? DEFAULT_PROJECT_ID
        : scopeProjectId || lastProjectId || (project.status === "ready" ? project.projectId : null);
  const refused = project.status === "refused";

  // Derived-state check at render time: switching projects never shows the previous project's settled answer.
  const current = refused
    ? FAILED
    : liveProjectId !== null && resolved.projectId === liveProjectId
      ? resolved.target
      : WAITING;

  useEffect(() => {
    if (!enabled) return;
    if (refused) {
      setResolved({ projectId: liveProjectId, target: FAILED });
      return;
    }
    if (!liveProjectId || current.settled || !gateway || status !== "connected") return;
    let cancelled = false;
    const settle = (next: ArcTargetState) => {
      if (!cancelled) setResolved({ projectId: liveProjectId, target: next });
    };
    gateway.request("arc.target", { projectId: liveProjectId }).then(
      (res) => settle(res.ok ? targetOf(res.payload) : FAILED),
      () => settle(FAILED),
    );
    return () => {
      cancelled = true;
    };
  }, [enabled, liveProjectId, refused, current.settled, gateway, status]);

  return current;
}
