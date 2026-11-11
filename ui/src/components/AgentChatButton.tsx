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
   * `overlay`: the touch-sized action on a gallery card's banner.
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
          ? "absolute right-3 top-3 z-10 h-11 w-11 border border-primary-foreground/20 bg-primary-foreground/10 text-primary-foreground backdrop-blur hover:bg-primary-foreground/20 hover:text-primary-foreground"
          : "absolute -bottom-1.5 -right-1.5 z-10 h-7 w-7 border-2 border-background shadow-md sm:-bottom-2 sm:-right-2 sm:h-9 sm:w-9 [&_svg]:size-3.5 sm:[&_svg]:size-4",
        className,
      )}
    >
      <MessageCircle aria-hidden="true" />
    </Button>
  );
}
