import { AlertTriangle, FolderOpen, Trash2 } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";

import { MODEL_ROW_HOVER_FILL } from "@/components/model-row-surface";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import type { Team } from "@/gateway/teamsApi";
import { cn } from "@/lib/utils";
import { MemberFace } from "./MemberFace";
import { WARNING_TEXT } from "@/components/warning-text";
import { memberOutsideProject, resolveMemberAgent, type TeamRoster } from "./team-members";
import { teamPageHref } from "./team-routes";

/** How many faces a row shows before "+N". */
const FACES = 5;

/**
 * One team on the Teams list: its name and summary, up to five member faces
 * and the count, a tag when some members are outside the project on screen or
 * gone, and in All projects the projects it is in. Pressing it opens the team;
 * its `...` menu, and a right-click, hold Open, Duplicate team and Delete team.
 */
export function TeamRow({
  team,
  roster,
  project,
  projectNames,
  duplicate,
  deleting,
  onDelete,
}: {
  team: Team;
  roster: TeamRoster;
  /** The project the members are checked against; null when they are not. */
  project: string | null;
  /** The team's projects by name, shown in All projects; null elsewhere. */
  projectNames: string[] | null;
  /** Duplicate team, from the page's `useTeamDuplicate`. */
  duplicate: RowAction;
  deleting: boolean;
  onDelete: (team: Team) => void;
}) {
  const navigate = useNavigate();
  const agents = team.members.map((member) => ({ member, agent: resolveMemberAgent(member, roster) }));
  const outside = project === null ? 0 : agents.filter(({ member, agent }) => memberOutsideProject(member, agent)).length;
  const missing = agents.filter(({ agent }) => agent.kind === "missing").length;
  const count = team.members.length === 1 ? "1 member" : `${team.members.length} members`;
  const tags = [
    ...(outside > 0 ? [`${outside} not in ${project}`] : []),
    ...(missing > 0 ? [`${missing} missing`] : []),
  ];
  const menu: RowAction[] = [
    { key: "open", label: "Open", icon: FolderOpen, onSelect: () => navigate(teamPageHref(team.id)) },
    duplicate,
    {
      key: "delete",
      label: deleting ? "Deleting…" : "Delete team",
      icon: Trash2,
      destructive: true,
      separatorBefore: true,
      disabled: deleting,
      onSelect: () => { if (!deleting) onDelete(team); },
    },
  ];

  return (
    <RowActionsContextMenu items={menu}>
      <li data-team={team.id} className={cn("flex items-start gap-1 px-2 py-1.5", MODEL_ROW_HOVER_FILL)}>
        <Link
          to={teamPageHref(team.id)}
          className="flex min-h-11 min-w-0 flex-1 flex-col gap-x-6 gap-y-2 rounded-lg px-2 py-1.5 sm:flex-row sm:items-start"
        >
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-foreground">{team.name}</span>
            {team.summary ? <span className="mt-0.5 block truncate text-xs text-muted-foreground">{team.summary}</span> : null}
            {projectNames && projectNames.length > 0 ? (
              <span className="mt-0.5 block truncate text-xs text-muted-foreground">In {projectNames.join(", ")}</span>
            ) : null}
          </span>
          <span className="flex shrink-0 flex-col gap-1 sm:w-56">
            <span className="flex items-center gap-2">
              {agents.length > 0 ? (
                <span aria-hidden className="flex -space-x-1.5">
                  {agents.slice(0, FACES).map(({ member, agent }) => (
                    <MemberFace key={member.agentId} agent={agent} shape="round" className="h-6 w-6 ring-2 ring-card" />
                  ))}
                </span>
              ) : null}
              {agents.length > FACES ? <span className="text-xs text-muted-foreground">+{agents.length - FACES}</span> : null}
              <span className="text-xs text-muted-foreground">{count}</span>
            </span>
            {tags.length > 0 ? (
              <span className={cn("flex items-center gap-1 text-xs", WARNING_TEXT)} data-team-row-warning>
                <AlertTriangle aria-hidden className="h-3.5 w-3.5 shrink-0" />
                {tags.join(" · ")}
              </span>
            ) : null}
          </span>
        </Link>
        <RowActionsDropdown items={menu} ariaLabel={`${team.name} actions`} align="end" sheetTitle={team.name} triggerClassName="mt-1.5" />
      </li>
    </RowActionsContextMenu>
  );
}
