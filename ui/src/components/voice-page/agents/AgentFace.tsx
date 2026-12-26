import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { cn } from "@/lib/utils";
import type { AgentEntry } from "@/monitors/agents";

/** An agent's picture beside its name, which says who it is; the size is the caller's. */
export function AgentFace({ agent, className }: { agent: AgentEntry; className?: string }) {
  return (
    <img
      src={getAgentAvatarUrl(agent)}
      alt=""
      onError={handleAvatarError(agent)}
      className={cn("shrink-0 rounded-full bg-[hsl(var(--tile-chip))] object-cover [corner-shape:round]", className)}
    />
  );
}
