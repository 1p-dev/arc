import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useSession } from "@/contexts/SessionContext";
import { newChatPathForSelection, normaliseSidebarAgentSelection } from "@/lib/sidebar-agent-scope";

export function useStartAgentChat(): (agentId: string) => void {
  const navigate = useNavigate();
  const { resetChat } = useSession();

  return useCallback(
    (agentId: string) => {
      const safeAgentId = normaliseSidebarAgentSelection(agentId) ?? "main";
      resetChat(safeAgentId);
      navigate(newChatPathForSelection(safeAgentId));
    },
    [navigate, resetChat],
  );
}
