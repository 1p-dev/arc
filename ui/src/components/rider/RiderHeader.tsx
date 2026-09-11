import { ArrowUpRight, MoreHorizontal, Pin, Type } from "lucide-react";

import { AgentPicker } from "@/components/AgentPicker";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { EASY_MARK_DATA_URI } from "@/lib/easy-mark";
import { riderAgentChips, type RiderFont } from "@/lib/rider-panel";
import { cn } from "@/lib/utils";
import type { AgentUsageMap } from "@/hooks/useAgentUsage";
import type { AgentEntry } from "@/monitors/agents";

function agentName(agent: AgentEntry): string {
  return agent.name || agent.id;
}

/**
 * The panel's one header bar, 52 px (planning/easy-rider/SIDEBAR.md): the Easy
 * mark, the three most recently used agents as chips with the current one
 * filled navy, the site's agent picker behind a "...", then the pin and
 * "Open in browser".
 *
 * Names are truncated to a fixed width with the full name as a tooltip, so a
 * long agent name cannot push the row's controls off a 380 px panel.
 */
export function RiderHeader({
  agents,
  usage,
  currentAgentId,
  onSelectAgent,
  onOpenInBrowser,
  font,
  onToggleFont,
  pinned,
  onTogglePin,
}: {
  agents: AgentEntry[];
  usage: AgentUsageMap;
  currentAgentId: string | null;
  onSelectAgent: (agentId: string) => void;
  onOpenInBrowser: () => void;
  font: RiderFont;
  onToggleFont: () => void;
  /** Keep the panel on screen when the person clicks away. Supplied only in the
   *  side-panel presentation, where a shell owns the window and reads the pin
   *  off the page URL's fragment; omitted elsewhere, where nothing dismisses
   *  the page and the control would mean nothing. */
  pinned?: boolean;
  onTogglePin?: () => void;
}) {
  const chips = riderAgentChips(agents, usage, currentAgentId);
  return (
    <header className="flex h-[52px] shrink-0 items-center gap-2 overflow-hidden border-b border-border bg-background px-3">
      <img src={EASY_MARK_DATA_URI} alt="Easy" className="h-5 w-5 shrink-0" />
      <div className="flex min-w-0 items-center gap-1.5">
        {chips.map((agent) => {
          const current = agent.id === currentAgentId;
          return (
            <Tooltip key={agent.id}>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-current={current ? "true" : undefined}
                  onClick={() => onSelectAgent(agent.id)}
                  className={cn(
                    // Not shrink-0: the chips are the only part of the bar
                    // that may give ground, so at 380 px their names
                    // ellipsise rather than pushing the controls off the end.
                    "flex h-8 min-w-0 items-center gap-1.5 rounded-full border py-0 pl-1 pr-2.5 text-[13px] font-medium transition-colors",
                    current
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-card text-foreground hover:bg-accent",
                  )}
                >
                  <img
                    src={getAgentAvatarUrl(agent)}
                    onError={handleAvatarError(agent)}
                    alt=""
                    className="h-6 w-6 shrink-0 rounded-full object-cover"
                  />
                  <span className="max-w-[76px] truncate">{agentName(agent)}</span>
                </button>
              </TooltipTrigger>
              <TooltipContent>{agentName(agent)}</TooltipContent>
            </Tooltip>
          );
        })}
      </div>
      <AgentPicker
        agents={agents}
        value={currentAgentId ?? undefined}
        onChange={onSelectAgent}
        trigger={
          <button
            type="button"
            title="All agents"
            aria-label="All agents"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border bg-background text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
          </button>
        }
      />
      <div className="flex-1" />
      <button
        type="button"
        onClick={onToggleFont}
        title={font === "os" ? "Use the Easy font" : "Use this computer's font"}
        aria-label={font === "os" ? "Use the Easy font" : "Use this computer's font"}
        aria-pressed={font === "inter"}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <Type className="h-4 w-4" aria-hidden="true" />
      </button>
      {onTogglePin && (
        <button
          type="button"
          onClick={onTogglePin}
          title={pinned ? "Let the panel close" : "Keep the panel open"}
          aria-label={pinned ? "Let the panel close" : "Keep the panel open"}
          aria-pressed={pinned ? "true" : "false"}
          className={cn(
            "flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-accent hover:text-foreground",
            pinned ? "text-foreground" : "text-muted-foreground",
          )}
        >
          <Pin className={cn("h-4 w-4", pinned && "fill-current")} aria-hidden="true" />
        </button>
      )}
      <button
        type="button"
        onClick={onOpenInBrowser}
        title="Open in browser"
        aria-label="Open in browser"
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border bg-background text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
      </button>
    </header>
  );
}
