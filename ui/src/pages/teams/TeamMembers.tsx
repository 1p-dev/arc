import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Plus, Users } from "lucide-react";
import { toast } from "sonner";

import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import type { Team, TeamMember } from "@/gateway/teamsApi";
import { cn } from "@/lib/utils";
import { TeamView } from "@/components/team-view/TeamView";
import type { TeamViewEntry } from "@/components/team-view/types";
import { MemberRow } from "./MemberRow";
import { MemberSheet } from "./MemberSheet";
import { MembersProjectNotice } from "./MembersProjectNotice";
import { RemoveMemberDialog } from "./RemoveMemberDialog";
import { useTeamActions } from "./team-queries";
import { addMemberBlocked, canBeTeamMember, memberOutsideProject, resolveMemberAgent, type TeamRoster } from "./team-members";
import { useAddAgentToProject, type AgentToAdd } from "./useAddAgentToProject";

/** The open control of a member's row, looked for in the section, which stays mounted. */
function rowButton(root: HTMLElement | null, agentId: string): HTMLElement | null {
  const row = Array.from(root?.querySelectorAll<HTMLElement>("[data-team-member-row]") ?? [])
    .find((element) => element.getAttribute("data-team-member-row") === agentId);
  return row?.querySelector<HTMLElement>("[data-member-open]") ?? null;
}

/**
 * After a member is removed, focus lands on the member now in its place (or
 * the one before, at the end of the list), else on Add member: never on the
 * page body, where the removed row's controls left it.
 *
 * The rows are looked for in the section, which stays mounted, never in the
 * list: the list goes with its last member, and a list held from before
 * still holds the removed row, detached, where focus goes nowhere.
 */
function useFocusAfterRemoval(
  root: RefObject<HTMLElement>,
  add: RefObject<HTMLButtonElement>,
  members: readonly TeamMember[],
): (removed: { agentId: string; index: number }) => void {
  const [removed, setRemoved] = useState<{ agentId: string; index: number } | null>(null);
  useEffect(() => {
    // Wait for the list without the removed member, then move focus once.
    if (!removed || members.some((member) => member.agentId === removed.agentId)) return;
    const rows = Array.from(root.current?.querySelectorAll<HTMLElement>("[data-team-member-row] [data-member-open]") ?? []);
    const target = rows.length > 0 ? rows[Math.min(removed.index, rows.length - 1)] : add.current;
    target?.focus();
    setRemoved(null);
  }, [add, members, removed, root]);
  return setRemoved;
}

/**
 * The sheet's state: open or closing, the member it was opened on (none to add one) and where from, so closing it
 * gives focus back to the row or the member's tile in the team view that was pressed.
 */
type SheetState = { open: boolean; member: TeamMember | null; from: "row" | "view" };

/** A member's tile in the team view, looked for in the section as the rows are. */
function viewTile(root: HTMLElement | null, agentId: string): HTMLElement | null {
  return Array.from(root?.querySelectorAll<HTMLElement>("[data-team-view-member]") ?? []).find((tile) => tile.getAttribute("data-team-view-member") === agentId) ?? null;
}

/**
 * The team's members, on its first tab: the heading with its count and Add
 * member, the project notice when some agents are outside the project on
 * screen, one row a member, and the team view beside them from 1280px (under
 * them below that): the managers and workers, the workers stacked in groups by
 * role. Pressing a row or a member in the view opens the member's sheet; who is
 * in the team, and in the project, changes at once.
 */
export function TeamMembers({
  team,
  roster,
  project,
  note,
}: {
  team: Team;
  roster: TeamRoster;
  /** The project the members are checked against; null when they are not (All projects, Projects off, a team outside it). */
  project: string | null;
  /** One line under the heading saying why the members are not checked. */
  note?: ReactNode;
}) {
  const actions = useTeamActions();
  const headingId = useId();
  const reasonId = useId();
  const rootRef = useRef<HTMLElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const focusAfterRemoval = useFocusAfterRemoval(rootRef, addRef, team.members);
  const { add, addingIds, dialog } = useAddAgentToProject();
  const [sheet, setSheet] = useState<SheetState>({ open: false, member: null, from: "row" });
  const [confirming, setConfirming] = useState<TeamMember | null>(null);

  const choices = useMemo(() => {
    const inTeam = new Set(team.members.map((member) => member.agentId));
    return roster.agents.filter((agent) => canBeTeamMember(agent) && !inTeam.has(agent.id));
  }, [roster.agents, team.members]);
  const blocked = addMemberBlocked(team, roster, choices.length);
  const rows = team.members.map((member) => ({ member, agent: resolveMemberAgent(member, roster) }));
  const outside: AgentToAdd[] = project === null
    ? []
    : rows.filter(({ member, agent }) => memberOutsideProject(member, agent)).map(({ member, agent }) => ({ id: member.agentId, name: agent.name }));
  const inProject = team.members.filter((member) => member.inProject === true).length;
  const total = team.members.length;
  const viewEntries: TeamViewEntry[] = rows.map(({ member, agent }) => ({
    ...member,
    agent,
    outside: project !== null && memberOutsideProject(member, agent),
  }));

  const openSheet = (member: TeamMember | null, from: SheetState["from"] = "row") => setSheet({ open: true, member, from });
  const removeMember = async (member: TeamMember): Promise<boolean> => {
    const index = team.members.findIndex((m) => m.agentId === member.agentId);
    try {
      await actions.removeMember(team.id, member.agentId);
      setSheet((current) => (current.member?.agentId === member.agentId ? { ...current, open: false } : current));
      focusAfterRemoval({ agentId: member.agentId, index });
      return true;
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Could not remove the member.");
      return false;
    }
  };

  const addButton = (
    <div className="flex min-w-0 flex-col items-end gap-1">
      <Button
        ref={addRef}
        type="button"
        size="sm"
        className="h-11 gap-1.5 px-3 text-xs sm:h-8"
        disabled={blocked !== null}
        aria-describedby={blocked ? reasonId : undefined}
        onClick={() => openSheet(null)}
      >
        <Plus aria-hidden className="h-3.5 w-3.5" strokeWidth={2.5} />
        Add member
      </Button>
      {/* Written on the page, not only on hover, so keyboard, touch and screen-reader users get it. */}
      {blocked ? <p id={reasonId} className="max-w-60 text-right text-xs text-muted-foreground">{blocked}</p> : null}
    </div>
  );

  return (
    <section ref={rootRef} aria-labelledby={headingId} className="space-y-4" data-team-members>
      <SectionHeader
        headingId={headingId}
        title="Members"
        count={project === null
          ? <SectionCount value={total} label={total === 1 ? "member" : "members"} />
          : <SectionCount value={inProject} total={total} label={`in ${project}`} />}
        actions={addButton}
      />
      {note}
      {project !== null ? (
        <MembersProjectNotice
          outside={outside}
          project={project}
          adding={addingIds.size > 0}
          onAdd={() => void add(outside)}
        />
      ) : null}
      {total === 0 ? (
        <EmptyState icon={Users} title="No members yet" description="Add an agent to the team, then say what it is for here." />
      ) : null}
      {/* Kept mounted with no members, hidden, so the team view is there to grow in the first member added. */}
      <div className={cn("grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem] xl:items-start", total === 0 && "hidden")}>
        <ul aria-label={`Members of ${team.name}`} className={cn(SECTION_LIST_CLASS, "overflow-hidden")}>
          {rows.map(({ member, agent }) => (
            <MemberRow
              key={member.agentId}
              member={member}
              agent={agent}
              project={project}
              adding={addingIds.has(member.agentId)}
              anyAdding={addingIds.size > 0}
              onOpen={() => openSheet(member)}
              onAddToProject={() => void add([{ id: member.agentId, name: agent.name }])}
              onRemove={() => setConfirming(member)}
            />
          ))}
        </ul>
        <div data-team-view-panel className="min-w-0 rounded-xl bg-card p-4 shadow-surface">
          <TeamView
            entries={viewEntries}
            label={`${team.name}, managers and workers`}
            projectName={project}
            scrollClassName="max-h-[36rem]"
            onOpen={(agentId) => openSheet(team.members.find((member) => member.agentId === agentId) ?? null, "view")}
          />
        </div>
      </div>
      <MemberSheet
        open={sheet.open}
        onOpenChange={(open) => setSheet((current) => ({ ...current, open }))}
        team={team}
        member={sheet.member ?? undefined}
        roster={roster}
        choices={choices}
        onRemove={removeMember}
        returnFocus={() => {
          if (!sheet.member) return addRef.current;
          const row = rowButton(rootRef.current, sheet.member.agentId);
          return sheet.from === "view" ? viewTile(rootRef.current, sheet.member.agentId) ?? row : row;
        }}
      />
      <RemoveMemberDialog
        open={confirming !== null}
        name={confirming ? resolveMemberAgent(confirming, roster).name : ""}
        teamName={team.name}
        onCancel={() => setConfirming(null)}
        onConfirm={() => {
          const member = confirming;
          setConfirming(null);
          if (member) void removeMember(member);
        }}
      />
      {dialog}
    </section>
  );
}
