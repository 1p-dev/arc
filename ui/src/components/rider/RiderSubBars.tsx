import { ChevronDown } from "lucide-react";
import { AgentPicker } from "@/components/AgentPicker";
import { ChevronLeft, Pin } from "lucide-react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { agentLine } from "@/lib/agentLine";
import { cn } from "@/lib/utils";
import type { AgentEntry } from "@/monitors/agents";

/** The agent-selected sub-bar, 56 px: avatar, name and one line about it. */
export function RiderAgentBar({
  agent,
  agents,
  onSelectAgent,
}: {
  agent: AgentEntry | undefined;
  /** Every agent, for the picker the avatar's chevron opens. */
  agents?: AgentEntry[];
  onSelectAgent?: (agentId: string) => void;
}) {
  if (!agent) return <div className="h-14 shrink-0 border-b border-border bg-background" />;
  const name = agent.name || agent.id;
  const avatar = (
    <img
      src={getAgentAvatarUrl(agent)}
      onError={handleAvatarError(agent)}
      alt=""
      className="h-[30px] w-[30px] shrink-0 rounded-full object-cover"
    />
  );
  return (
    <div className="flex h-14 shrink-0 items-center gap-2.5 border-b border-border bg-background px-4">
      {agents && onSelectAgent ? (
        // The web app's sign that an avatar opens the agent picker: a small
        // chevron at its corner (operator, 2026-09-13, "so people know they
        // can click it"). The open agent lives here, not in the header's
        // shortcut row, so this is where the picker hangs.
        <span className="relative shrink-0">
          {avatar}
          <AgentPicker
            agents={agents}
            value={agent.id}
            onChange={onSelectAgent}
            trigger={
              <button
                type="button"
                title="Choose an agent"
                aria-label="Choose an agent"
                className="absolute -bottom-0.5 -right-1 flex h-4 w-4 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm hover:text-foreground"
              >
                <ChevronDown className="h-3 w-3" aria-hidden="true" />
              </button>
            }
          />
        </span>
      ) : (
        avatar
      )}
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
