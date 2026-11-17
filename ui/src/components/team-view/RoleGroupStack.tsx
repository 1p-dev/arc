import { ChevronDown } from "lucide-react";
import { useEffect, useId, useRef } from "react";

import { cn } from "@/lib/utils";
import { MemberFace } from "@/pages/teams/MemberFace";
import { useKeepFocus } from "./focus-rescue";
import { MemberTile } from "./MemberTile";
import type { RoleGroup } from "./team-groups";
import type { TeamViewEntry } from "./types";
import { growthClass, type Phase } from "./use-growth";

/** How many faces a collapsed group stacks: the newest members, so one just added shows. */
export const STACK_FACES = 3;

type Shared = {
  /** Each member's phase, by agent id; a member not in it is settled. */
  phases: ReadonlyMap<string, Phase>;
  projectName: string | null;
  onOpenMember?: (agentId: string) => void;
};

/** A member as one item of a list. */
function MemberItem({ entry, phases, projectName, onOpenMember }: Shared & { entry: TeamViewEntry }) {
  return (
    <li>
      <MemberTile entry={entry} phase={phases.get(entry.agentId) ?? "settled"} projectName={projectName} onOpen={onOpenMember} />
    </li>
  );
}

/**
 * A group of several as one tile: the overlapping faces over the role's name and the count, a button that opens the
 * group to its members in a recessed track as the chart's tray was. It is its own component so that, when the group
 * stops being a stack, keyboard focus on its button is kept in the view as it unmounts.
 */
function StackTile({
  group,
  staying,
  open,
  onToggle,
  ...shared
}: Shared & { group: RoleGroup<TeamViewEntry>; staying: TeamViewEntry[]; open: boolean; onToggle: () => void }) {
  const panelId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  useKeepFocus(buttonRef, false);
  const phaseOf = (entry: TeamViewEntry): Phase => shared.phases.get(entry.agentId) ?? "settled";
  // The group as a whole grows in when every one of its members did, as a new role's first workers do.
  const groupPhase: Phase = staying.every((entry) => phaseOf(entry) === "entering") ? "entering" : "settled";
  const faces = staying.slice(-STACK_FACES);
  return (
    <li data-team-view-group={group.label} className={cn("flex flex-col items-center", open && "basis-full", growthClass(groupPhase))}>
      <button
        ref={buttonRef}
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
          {group.members.map((entry) => (
            <MemberItem key={entry.agentId} entry={entry} {...shared} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/**
 * The workers of one role. Collapsed, a stack of overlapping faces with its role and count; pressed (or Enter or
 * Space) it opens to its members, and `aria-expanded` says which. A group of one has nothing to open and shows its
 * member itself, so the view never makes a person press to see one agent. A removed member stays in its slot for its
 * exit and the count leaves it out; one that was only a face in a collapsed stack just goes with the stack, rather
 * than appearing as a tile to leave.
 */
export function RoleGroupStack({
  group,
  open,
  onToggle,
  ...shared
}: Shared & { group: RoleGroup<TeamViewEntry>; open: boolean; onToggle: () => void }) {
  const staying = group.members.filter((entry) => (shared.phases.get(entry.agentId) ?? "settled") !== "leaving");
  const stack = staying.length > 1;
  // Whether the last commit drew a stack: read here to tell a member that was a face from one that was a tile.
  const wasStack = useRef(false);
  useEffect(() => {
    wasStack.current = stack;
  });
  if (stack) return <StackTile group={group} staying={staying} open={open} onToggle={onToggle} {...shared} />;
  const shown = wasStack.current && !open ? staying : group.members;
  return (
    <>
      {shown.map((entry) => (
        <MemberItem key={entry.agentId} entry={entry} {...shared} />
      ))}
    </>
  );
}
