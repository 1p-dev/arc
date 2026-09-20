import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { ChevronDown, Search, Users } from "lucide-react";

import { RemoteAgentBadge } from "@/components/agents/RemoteAgentBadge";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useIsMobile } from "@/hooks/use-mobile";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { agentLine } from "@/lib/agentLine";
import { cn } from "@/lib/utils";
import type { AgentEntry } from "@/monitors/agents";

/**
 * Value reported for the "All trusted agents" row (rendered first when
 * `includeAllTrusted` is set). Callers map it to their own principal type.
 */
export const AGENT_PICKER_ALL_TRUSTED = "trusted-agents";

export type AgentPickerSpecialOption = {
  value: string;
  label: string;
  hint?: string;
};

function displayName(agent: AgentEntry): string {
  return agent.name || agent.id;
}

/**
 * The house agent picker (same look as the homepage composer selector): a
 * compact trigger showing the chosen agent, opening a nub-anchored popover
 * with a flush search box and avatar + name + description rows.
 *
 * Pass `trigger` to restyle the affordance (e.g. a `+ Add` chip in a
 * multi-select) and `excludeIds` to hide already-chosen agents.
 */
export function AgentPicker({
  agents,
  value,
  onChange,
  includeAllTrusted = false,
  placeholder = "Choose an agent",
  disabled = false,
  triggerClassName,
  trigger,
  excludeIds,
  specialOption,
}: {
  agents: AgentEntry[];
  /** Agent id, or `AGENT_PICKER_ALL_TRUSTED` when `includeAllTrusted` is set. */
  value?: string;
  onChange: (value: string) => void;
  includeAllTrusted?: boolean;
  placeholder?: string;
  disabled?: boolean;
  triggerClassName?: string;
  /** Custom trigger element (rendered asChild) in place of the default box. */
  trigger?: ReactElement;
  /** Agent ids (and optionally AGENT_PICKER_ALL_TRUSTED) to hide from the list. */
  excludeIds?: string[];
  /** Extra first row above the agents (for example an all-agents scope). */
  specialOption?: AgentPickerSpecialOption;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [scrolled, setScrolled] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const isMobile = useIsMobile();

  const filtered = useMemo(() => {
    const excluded = new Set(excludeIds ?? []);
    const needle = search.trim().toLowerCase();
    return agents.filter(
      (agent) =>
        !excluded.has(agent.id) &&
        (!needle ||
          displayName(agent).toLowerCase().includes(needle) ||
          agentLine(agent).toLowerCase().includes(needle)),
    );
  }, [agents, search, excludeIds]);

  useEffect(() => {
    if (!open) {
      setSearch("");
      setScrolled(false);
      return;
    }
    // Don't auto-focus search on mobile -- it opens the keyboard.
    if (isMobile) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 50);
    return () => window.clearTimeout(timer);
  }, [open, isMobile]);

  const showAllTrusted =
    includeAllTrusted && !(excludeIds ?? []).includes(AGENT_PICKER_ALL_TRUSTED);
  const allTrustedSelected = includeAllTrusted && value === AGENT_PICKER_ALL_TRUSTED;
  const specialSelected = specialOption !== undefined && specialOption.value === value;
  const selectedAgent = allTrustedSelected || specialSelected
    ? undefined
    : agents.find((agent) => agent.id === value);
  const triggerLabel = specialSelected
    ? specialOption.label
    : allTrustedSelected
      ? "All trusted agents"
      : selectedAgent
        // `||`, not `??`: an unset picker holds "" rather than undefined, and
        // an empty string is not a label. It left the trigger with no visible
        // text and no accessible name at all -- a button announced as nothing,
        // which a live browser check caught and no unit test had.
        ? displayName(selectedAgent)
        : value || placeholder;

  const pick = (next: string) => {
    onChange(next);
    setOpen(false);
  };

  const defaultTrigger = (
    <button
      type="button"
      disabled={disabled}
      aria-label={triggerLabel}
      className={cn(
        "group flex h-11 w-full min-w-0 items-center gap-2 rounded-md border border-border bg-card px-2.5 text-left text-xs transition-colors hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50 sm:h-8",
        triggerClassName,
      )}
    >
      {allTrustedSelected || specialSelected ? (
        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <Users className="h-3 w-3" aria-hidden="true" />
        </span>
      ) : selectedAgent ? (
        <img
          src={getAgentAvatarUrl(selectedAgent)}
          onError={handleAvatarError(selectedAgent)}
          alt=""
          className="h-5 w-5 shrink-0 rounded-full object-cover"
        />
      ) : null}
      <span className={cn("min-w-0 flex-1 truncate", !value && "text-muted-foreground")}>
        {triggerLabel}
      </span>
      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
    </button>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger ?? defaultTrigger}</PopoverTrigger>
      <PopoverContent align="start" side="bottom" arrow collisionPadding={8} className="w-72 p-0">
        <div
          className={cn(
            "relative z-10 rounded-t-xl bg-popover transition-shadow",
            scrolled && "shadow-[0_5px_8px_-4px_rgba(0,0,0,0.18)]",
          )}
        >
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            ref={inputRef}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search agents..."
            aria-label="Search agents"
            className="w-full rounded-t-xl bg-transparent py-2.5 pl-9 pr-3 text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
        <div
          className="max-h-72 overflow-y-auto rounded-b-xl"
          onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}
        >
          <div className="py-1">
            {specialOption ? (
              <button
                type="button"
                onClick={() => pick(specialOption.value)}
                className={cn(
                  "flex min-h-[3rem] w-full items-center gap-2 px-2.5 py-1.5 text-left transition-colors",
                  specialSelected ? "bg-[hsl(var(--brand-950))]" : "hover:bg-accent",
                )}
              >
                <span
                  className={cn(
                    "flex h-7 w-7 shrink-0 items-center justify-center rounded-full",
                    specialSelected ? "bg-white/10 text-white" : "bg-muted text-muted-foreground",
                  )}
                >
                  <Users className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className={cn("truncate text-[13px] font-medium", specialSelected ? "text-white" : "text-foreground")}>
                    {specialOption.label}
                  </div>
                  {specialOption.hint ? (
                    <div className={cn("truncate text-[11px]", specialSelected ? "text-white/70" : "text-muted-foreground")}>
                      {specialOption.hint}
                    </div>
                  ) : null}
                </div>
              </button>
            ) : null}
            {showAllTrusted ? (
              <button
                type="button"
                onClick={() => pick(AGENT_PICKER_ALL_TRUSTED)}
                className={cn(
                  "flex min-h-[3rem] w-full items-center gap-2 px-2.5 py-1.5 text-left transition-colors",
                  allTrustedSelected ? "bg-[hsl(var(--brand-950))]" : "hover:bg-accent",
                )}
              >
                <span
                  className={cn(
                    "flex h-7 w-7 shrink-0 items-center justify-center rounded-full",
                    allTrustedSelected ? "bg-white/10 text-white" : "bg-muted text-muted-foreground",
                  )}
                >
                  <Users className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
                <div
                  className={cn(
                    "min-w-0 flex-1 text-[11px] leading-snug",
                    allTrustedSelected ? "text-white/70" : "text-muted-foreground",
                  )}
                >
                  <span className={cn("text-[13px] font-medium", allTrustedSelected ? "text-white" : "text-foreground")}>
                    All trusted agents
                  </span>{" "}
                  Every trusted ordinary agent
                </div>
              </button>
            ) : null}
            {filtered.map((agent) => {
              const agentName = displayName(agent);
              const isSelected = !allTrustedSelected && agent.id === value;
              return (
                <button
                  type="button"
                  key={agent.id}
                  onClick={() => pick(agent.id)}
                  className={cn(
                    "flex min-h-[3rem] w-full items-center gap-2 px-2.5 py-1.5 text-left transition-colors",
                    isSelected ? "bg-[hsl(var(--brand-950))]" : "hover:bg-accent",
                  )}
                >
                  <img
                    src={getAgentAvatarUrl(agent)}
                    onError={handleAvatarError(agent)}
                    alt={agentName}
                    className="h-7 w-7 shrink-0 rounded-full object-cover"
                  />
                  <div
                    className={cn(
                      "line-clamp-2 min-w-0 flex-1 text-[11px] leading-snug",
                      isSelected ? "text-white/70" : "text-muted-foreground",
                    )}
                  >
                    <span className={cn("text-[13px] font-medium", isSelected ? "text-white" : "text-foreground")}>
                      {agentName}
                    </span>{" "}
                    {/* Where it runs is part of choosing it: a shared agent
                        answers from another installation and holds none of
                        this one's files, memory or tools. */}
                    {isRemoteAgent(agent) ? <RemoteAgentBadge className="align-middle" /> : null}{" "}
                    {agentLine(agent)}
                  </div>
                </button>
              );
            })}
            {filtered.length === 0 && (
              <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                {agents.length === 0 ? "No agents available" : "No agents found"}
              </div>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
