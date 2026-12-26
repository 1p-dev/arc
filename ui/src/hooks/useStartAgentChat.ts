import { useCallback } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useSession } from "@/contexts/SessionContext";
import { withPresentationSearch } from "@/lib/presentation";
import { newChatPathForSelection, normaliseSidebarAgentSelection } from "@/lib/sidebar-agent-scope";

export function useStartAgentChat(): (agentId: string) => void {
  const navigate = useNavigate();
  const { search } = useLocation();
  const { resetChat } = useSession();

  return useCallback(
    (agentId: string) => {
      const safeAgentId = normaliseSidebarAgentSelection(agentId) ?? "main";
      resetChat(safeAgentId);
      // The Sidekick panel stays on its own route, and a Sidekick window keeps its flag.
      navigate(withPresentationSearch(newChatPathForSelection(safeAgentId), search));
    },
    [navigate, resetChat, search],
  );
}
