import { ChevronLeft, Pin } from "lucide-react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { cn } from "@/lib/utils";
import type { AgentEntry } from "@/monitors/agents";

/** One line about the agent, in the same order the site's agent picker reads
 *  it, so the panel says what every other surface says about that agent. */
function agentLine(agent: AgentEntry): string {
  return (
    agent.profile?.strengths
    || agent.profile?.description
    || agent.profile?.domain
    || agent.heartbeat?.model
    || agent.model
    || agent.id
  );
}

/** The agent-selected sub-bar, 56 px: avatar, name and one line about it. */
export function RiderAgentBar({ agent }: { agent: AgentEntry | undefined }) {
  if (!agent) return <div className="h-14 shrink-0 border-b border-border bg-background" />;
  const name = agent.name || agent.id;
  return (
    <div className="flex h-14 shrink-0 items-center gap-2.5 border-b border-border bg-background px-4">
      <img
        src={getAgentAvatarUrl(agent)}
        onError={handleAvatarError(agent)}
        alt=""
        className="h-[30px] w-[30px] shrink-0 rounded-full object-cover"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="truncate text-sm font-semibold leading-tight text-foreground">
              {name}
            </span>
          </TooltipTrigger>
          <TooltipContent>{name}</TooltipContent>
        </Tooltip>
        <span className="truncate text-xs leading-tight text-muted-foreground">
          {agentLine(agent)}
        </span>
      </div>
    </div>
  );
}

/**
 * The chat-open sub-bar, 40 px: a back chevron to the agent's chats, the
 * chat's title and its pin. Everything below it is the ordinary compact chat.
 */
export function RiderChatBar({
  title,
  pinned,
  pinBusy,
  onBack,
  onTogglePin,
}: {
  title: string;
  pinned: boolean;
  pinBusy: boolean;
  onBack: () => void;
  onTogglePin: () => void;
}) {
  return (
    <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border bg-background pl-1.5 pr-2">
      <button
        type="button"
        onClick={onBack}
        title="Back to chats"
        aria-label="Back to chats"
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <ChevronLeft className="h-4 w-4" aria-hidden="true" />
      </button>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold leading-tight text-foreground">
            {title}
          </span>
        </TooltipTrigger>
        <TooltipContent>{title}</TooltipContent>
      </Tooltip>
      <button
        type="button"
        onClick={onTogglePin}
        disabled={pinBusy}
        title={pinned ? "Unpin this chat" : "Pin this chat"}
        aria-label={pinned ? "Unpin this chat" : "Pin this chat"}
        aria-pressed={pinned}
        className={cn(
          "flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-accent disabled:opacity-50",
          pinned ? "text-primary" : "text-muted-foreground hover:text-foreground",
        )}
      >
        <Pin className={cn("h-4 w-4", pinned && "fill-current")} aria-hidden="true" />
      </button>
    </div>
  );
}
