import { ChevronDown } from "lucide-react";
import { useId } from "react";

import { cn } from "@/lib/utils";
import { MemberFace } from "@/pages/teams/MemberFace";
import { MemberTile } from "./MemberTile";
import type { RoleGroup } from "./team-groups";
import type { TeamViewEntry } from "./types";
import { growthClass, type Phase } from "./use-growth";

/** How many faces a collapsed group stacks: the newest members, so one just added shows. */
export const STACK_FACES = 3;

/**
 * The workers of one role. Collapsed, a stack of overlapping faces over the role's name and the count; pressed (or
 * Enter or Space) it opens to its members, in a recessed track as the chart's tray was, and `aria-expanded` says
 * which. A group of one has nothing to open and shows its member itself, so the view never makes a person press to
 * see one agent. A removed member stays in its slot for its exit; the count and the stack leave it out.
 */
export function RoleGroupStack({
  group,
  open,
  onToggle,
  phases,
  projectName,
  onOpenMember,
}: {
  group: RoleGroup<TeamViewEntry>;
  open: boolean;
  onToggle: () => void;
  /** Each member's phase, by agent id; a member not in it is settled. */
  phases: ReadonlyMap<string, Phase>;
  projectName: string | null;
  onOpenMember?: (agentId: string) => void;
}) {
  const panelId = useId();
  const phaseOf = (entry: TeamViewEntry): Phase => phases.get(entry.agentId) ?? "settled";
  const staying = group.members.filter((entry) => phaseOf(entry) !== "leaving");

  const tile = (entry: TeamViewEntry) => (
    <li key={entry.agentId}>
      <MemberTile entry={entry} phase={phaseOf(entry)} projectName={projectName} onOpen={onOpenMember} />
    </li>
  );
  if (staying.length <= 1) {
    return <>{group.members.map(tile)}</>;
  }

  // The group as a whole grows in when every one of its members did, as a new role's first workers do.
  const groupPhase: Phase = staying.every((entry) => phaseOf(entry) === "entering") ? "entering" : "settled";
  const faces = staying.slice(-STACK_FACES);
  return (
    <li data-team-view-group={group.label} className={cn("flex flex-col items-center", open && "basis-full", growthClass(groupPhase))}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={onToggle}
        className="flex w-[5.5rem] flex-col items-center gap-1 rounded-xl px-1 py-1.5 text-center transition-colors duration-150 hover:bg-accent"
      >
        <span aria-hidden className="flex h-11 items-center -space-x-3">
          {faces.map((entry) => (
            <span
              key={entry.agentId}
              className={cn("rounded-full ring-2 ring-card [corner-shape:round]", groupPhase === "settled" && growthClass(phaseOf(entry)))}
            >
              <MemberFace agent={entry.agent} shape="round" className="h-8 w-8" />
            </span>
          ))}
        </span>
        <span className="flex w-full items-center justify-center gap-0.5 text-xs font-medium text-foreground">
          <span className="truncate">{group.label}</span>
          <ChevronDown
            aria-hidden
            className={cn("h-3 w-3 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none", open && "rotate-180")}
          />
        </span>
        {/* The space is for the accessible name: "Worker 12 members". */}
        {" "}
        <span className="text-[10px] tabular-nums text-muted-foreground">
          {staying.length}
          {" "}
          <span className="sr-only">members</span>
        </span>
      </button>
      {open ? (
        <ul
          id={panelId}
          aria-label={`${group.label} members`}
          className="mt-1 flex w-full max-w-[25rem] flex-wrap justify-center gap-1 rounded-3xl bg-sidebar p-2"
        >
          {group.members.map(tile)}
        </ul>
      ) : null}
    </li>
  );
}
