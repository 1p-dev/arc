import { MessageCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useStartAgentChat } from "@/hooks/useStartAgentChat";
import { canChatWithAgent } from "@/lib/agent-detail-policy";
import { cn } from "@/lib/utils";

export function AgentChatButton({
  agentId,
  agentName,
  appearance = "label",
  className,
}: {
  agentId: string;
  agentName: string;
  appearance?: "label" | "overlay";
  className?: string;
}) {
  const startAgentChat = useStartAgentChat();
  const label = `Chat with ${agentName}`;
  const overlay = appearance === "overlay";

  if (!canChatWithAgent(agentId)) return null;

  return (
    <Button
      type="button"
      variant={overlay ? "ghost" : "default"}
      size={overlay ? "icon" : "default"}
      aria-label={label}
      title={label}
      onClick={(event) => {
        event.stopPropagation();
        startAgentChat(agentId);
      }}
      className={cn(
        overlay
          ? "absolute right-3 top-3 z-10 h-11 w-11 border border-primary-foreground/20 bg-primary-foreground/10 text-primary-foreground backdrop-blur hover:bg-primary-foreground/20 hover:text-primary-foreground"
          : "h-11 px-4",
        className,
      )}
    >
      <MessageCircle aria-hidden="true" />
      {!overlay && "Chat"}
    </Button>
  );
}
