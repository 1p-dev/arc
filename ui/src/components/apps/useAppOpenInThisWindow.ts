import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useProjectOptional } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { useIsMobile } from "@/hooks/use-mobile";
import { useStartChat } from "@/hooks/useStartChat";
import type { WorkspaceOpenTarget } from "@/lib/workspace-link";
import { useAgentsMonitor } from "@/monitors/hooks";
import type { AppContext } from "./app-frame-protocol";
import { resolveDefaultAgentIdFromList, type AppOpenAsk } from "./app-open";
import { openInThisWindow } from "./app-open-actions";

export type OpenAppInThisWindowOptions = {
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  context?: AppContext;
  defaultAgentId?: string;
  projectId?: string;
};

/**
 * Opens an app's validated `open` ask inside the current Arc window, wiring `useStartChat`, the live project scope,
 * and the install's real default agent id (never hardcoded to `"main"`).
 */
export function useAppOpenInThisWindow() {
  const navigate = useNavigate();
  const phone = useIsMobile();
  const startChat = useStartChat();
  const gateway = useGateway();
  const { data: agentsData } = useAgentsMonitor();
  const project = useProjectOptional();

  return useCallback(
    (ask: AppOpenAsk, options?: OpenAppInThisWindowOptions) => {
      const ctx = options?.context;
      const projectId = ctx
        ? ctx.allProjects
          ? undefined
          : ctx.projectId
        : (options?.projectId ?? (project && !project.allProjects ? project.scopeProjectId : undefined));
      const defaultAgentId =
        options?.defaultAgentId ||
        agentsData?.defaultId ||
        agentsData?.agents.find((agent) => agent.isDefault)?.id ||
        undefined;
      const resolveDefaultAgentId = async () => {
        const res = await gateway.request("agents.list", {});
        return res.ok ? resolveDefaultAgentIdFromList(res.payload) : null;
      };
      openInThisWindow(ask, navigate, window, options?.onWorkspaceOpen, {
        phone,
        projectId,
        defaultAgentId,
        resolveDefaultAgentId,
        startChat,
      });
    },
    [agentsData, gateway, navigate, phone, project, startChat],
  );
}
