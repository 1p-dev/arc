import { acpHarnessAvatarUrl, acpHarnessDisplayName } from "@/lib/acp-harness";
import { cn } from "@/lib/utils";

/**
 * The small mark on a harness agent's picture: the logo of the provider its
 * harness runs on (Claude Code, Codex), so a harness agent with a picture of
 * its own still says what it runs on (plan `harness-agents`, decision 1). A
 * sibling of `AgentAvatarLock`, in the same sizes and the same ring; the
 * caller places it, as it places the lock. A harness with no bundled logo
 * shows its name's first letter.
 */
export function AgentAvatarProviderBadge({
  harness,
  size = "md",
  className,
}: {
  harness: string;
  size?: "sm" | "md" | "lg" | "xl";
  className?: string;
}) {
  const dim =
    size === "sm" ? "h-4 w-4"
    : size === "lg" ? "h-6 w-6"
    : size === "xl" ? "h-8 w-8"
    : "h-5 w-5";
  const logo = acpHarnessAvatarUrl(harness);
  const name = acpHarnessDisplayName(harness);
  return (
    <span
      className={cn(
        "pointer-events-none absolute -top-1 -right-1 flex items-center justify-center overflow-hidden rounded-full border-2 border-background bg-background shadow-md",
        dim,
        className,
      )}
      title={`Runs on ${name}`}
      aria-label={`Runs on ${name}`}
      data-agent-provider-badge={harness}
    >
      {logo ? (
        <img src={logo} alt="" className="h-full w-full object-cover" draggable={false} />
      ) : (
        <span className="text-[9px] font-semibold leading-none text-foreground">{name.charAt(0).toUpperCase()}</span>
      )}
    </span>
  );
}
