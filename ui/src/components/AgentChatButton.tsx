import { MessageCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useStartAgentChat } from "@/hooks/useStartAgentChat";
import { canChatWithAgent } from "@/lib/agent-detail-policy";
import { cn } from "@/lib/utils";

export function AgentChatButton({
  agentId,
  agentName,
  appearance = "avatar",
  className,
}: {
  agentId: string;
  agentName: string;
  /**
   * `avatar`: a small round badge on the corner of the agent's picture on its
   * detail page, where the status corner's bell cannot cover it.
   * `overlay`: the action on a gallery card's picture, touch-sized on a
   * phone. Dark glass over the photograph, which the operator preferred to an
   * opaque card-tone button (2026-11-11); no backdrop blur, because a gallery
   * page would hold one resident blur layer per card (ui-performance).
   */
  appearance?: "avatar" | "overlay";
  className?: string;
}) {
  const startAgentChat = useStartAgentChat();
  const label = `Chat with ${agentName}`;

  if (!canChatWithAgent(agentId)) return null;

  return (
    <Button
      type="button"
      variant={appearance === "overlay" ? "ghost" : "default"}
      size="icon"
      aria-label={label}
      title={label}
      onClick={(event) => {
        event.stopPropagation();
        startAgentChat(agentId);
      }}
      className={cn(
        appearance === "overlay"
          ? "absolute right-2 top-2 z-10 h-11 w-11 border border-white/20 bg-black/40 text-white hover:bg-black/55 hover:text-white sm:h-9 sm:w-9"
          : "absolute -bottom-1.5 -right-1.5 z-10 h-7 w-7 border-2 border-background shadow-md sm:-bottom-2 sm:-right-2 sm:h-9 sm:w-9 [&_svg]:size-3.5 sm:[&_svg]:size-4",
        className,
      )}
    >
      <MessageCircle aria-hidden="true" />
    </Button>
  );
}
