import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useProjectOptional } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { useIsMobile } from "@/hooks/use-mobile";
import { useStartChat } from "@/hooks/useStartChat";
import type { WorkspaceOpenTarget } from "@/lib/workspace-link";
import type { AppContext } from "./app-frame-protocol";
import { resolveNewChatAgentIdFromList, type AppOpenAsk } from "./app-open";
import { openInThisWindow } from "./app-open-actions";

export type OpenAppInThisWindowOptions = {
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  context?: AppContext;
  verifiedAgentId?: string;
  projectId?: string;
};

/**
 * Opens an app's validated `open` ask inside the current Arc window, wiring `useStartChat`, the live project scope,
 * and fail-closed `agents.list` verification for both default (`""`) and named `new-chat` refs.
 */
export function useAppOpenInThisWindow() {
  const navigate = useNavigate();
  const phone = useIsMobile();
  const startChat = useStartChat();
  const gateway = useGateway();
  const project = useProjectOptional();

  return useCallback(
    (ask: AppOpenAsk, options?: OpenAppInThisWindowOptions) => {
      const ctx = options?.context;
      const projectId = ctx
        ? ctx.allProjects
          ? undefined
          : ctx.projectId
        : (options?.projectId ?? (project && !project.allProjects ? project.scopeProjectId : undefined));
      const resolveAgentId = async (ref: string) => {
        const res = await gateway.request("agents.list", {});
        return res.ok ? resolveNewChatAgentIdFromList(res.payload, ref) : null;
      };
      openInThisWindow(ask, navigate, window, options?.onWorkspaceOpen, {
        phone,
        projectId,
        verifiedAgentId: options?.verifiedAgentId,
        resolveAgentId,
        startChat,
      });
    },
    [gateway, navigate, phone, project, startChat],
  );
}
