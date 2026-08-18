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
  size?: "sm" | "md" | "lg" | "xl";
  className?: string;
}) {
  const dim =
    size === "sm" ? "h-4 w-4"
    : size === "lg" ? "h-6 w-6"
    : size === "xl" ? "h-8 w-8"
    : "h-5 w-5";
  const icon =
    size === "sm" ? "h-2.5 w-2.5"
    : size === "lg" ? "h-3.5 w-3.5"
    : size === "xl" ? "h-[18px] w-[18px]"
    : "h-3 w-3";
  return (
    <span
      className={cn(
        // A two-pixel ring in the card colour, not one: at this size the badge
        // overlaps the avatar enough that a hairline let the gold bleed into
        // the picture instead of reading as a badge sitting on top of it.
        "pointer-events-none absolute -bottom-1 -right-1 flex items-center justify-center rounded-full border-2 border-background bg-[hsl(var(--status-warn))] text-white shadow-md",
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
