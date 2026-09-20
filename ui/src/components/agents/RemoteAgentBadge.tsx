import { Globe } from "lucide-react";

import { REMOTE_AGENT_CONTROL_REASON } from "@/lib/a2a-connections";
import { cn } from "@/lib/utils";

/**
 * The mark on an agent that runs on another instance.
 *
 * One component for every surface that lists agents, so the roster, the picker
 * and the Connections page cannot end up calling the same fact three different
 * things. The word is carried in text rather than in a colour: a badge that is
 * only a tint says nothing to a screen reader and nothing in forced colours.
 *
 * It reports where the agent RUNS, which is a property of the row and not a
 * state that changes -- so it is not an availability tag and takes no part in
 * the intent-versus-automatic palette (`dev-skills/ui-design`). Whether a
 * shared agent can be used right now is a separate sentence, on the rows that
 * can answer it.
 */
export function RemoteAgentBadge({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground",
        className,
      )}
      title={REMOTE_AGENT_CONTROL_REASON}
      data-remote-agent-badge="true"
    >
      <Globe className="h-2.5 w-2.5" aria-hidden="true" />
      Shared with you
    </span>
  );
}
