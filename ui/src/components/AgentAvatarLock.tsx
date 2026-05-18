import { Lock } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Corner-anchored lock overlay for agent avatars, shown when the agent
 * is sandboxed. Signals to operators that this agent's tools / skills /
 * prompt cannot be edited from the agent's own session -- the owner
 * (main) writes into it from outside.
 */
export function AgentAvatarLock({
  size = "md",
  className,
}: {
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const dim = size === "sm" ? "h-4 w-4" : size === "lg" ? "h-6 w-6" : "h-5 w-5";
  const icon = size === "sm" ? "h-2.5 w-2.5" : size === "lg" ? "h-3.5 w-3.5" : "h-3 w-3";
  return (
    <span
      className={cn(
        "pointer-events-none absolute -bottom-0.5 -right-0.5 flex items-center justify-center rounded-full border border-background bg-[hsl(var(--status-warn))] text-white shadow-sm",
        dim,
        className,
      )}
      title="Sandboxed agent -- edited via its owner (main)"
      aria-label="Sandboxed agent"
    >
      <Lock className={icon} strokeWidth={2.5} />
    </span>
  );
}
