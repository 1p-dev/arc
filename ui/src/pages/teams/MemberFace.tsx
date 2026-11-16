import { UserX } from "lucide-react";

import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { cn } from "@/lib/utils";
import type { MemberAgent } from "./team-members";

/**
 * A member's face, the one place it is drawn: the agent's picture; a muted
 * placeholder while the agents are still loading; the crossed-out person for
 * an agent that no longer exists. `fill` covers a card's picture area, `round`
 * is an avatar of the size `className` gives. Decorative: the name beside it
 * is the accessible text.
 */
export function MemberFace({ agent, shape, className }: { agent: MemberAgent; shape: "fill" | "round"; className?: string }) {
  const frame = shape === "fill"
    ? "absolute inset-0 h-full w-full"
    : "shrink-0 rounded-full [corner-shape:round]";
  if (agent.kind === "agent") {
    return (
      <img
        src={getAgentAvatarUrl(agent.agent)}
        onError={handleAvatarError(agent.agent)}
        alt=""
        draggable={false}
        className={cn(frame, "object-cover", shape === "fill" && "object-[50%_25%]", className)}
      />
    );
  }
  return (
    <span aria-hidden className={cn(frame, "flex items-center justify-center bg-muted", className)}>
      {agent.kind === "missing" ? (
        <UserX className={cn("text-muted-foreground", shape === "fill" ? "-mt-6 h-8 w-8" : "h-4 w-4")} />
      ) : null}
    </span>
  );
}
