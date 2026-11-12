import { useId } from "react";
import { AlertTriangle, FolderOpen, Loader2, Pencil, Plus, UserMinus } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { MODEL_ROW_HOVER_FILL } from "@/components/model-row-surface";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { Button } from "@/components/ui/button";
import type { TeamMember } from "@/gateway/teamsApi";
import { cn } from "@/lib/utils";
import { MemberFace } from "./MemberFace";
import { memberOutsideProject, roleLabel, type MemberAgent } from "./team-members";

/** The warning tone a tag's words wear, as the project notices' (ui-tokens). */
export const WARNING_TEXT = "text-[hsl(var(--tone-warning-fg))]";

/** A member's role, or Missing for an agent that no longer exists, as a chip. */
export function RoleChip({ role, missing }: { role: string; missing: boolean }) {
  return (
    <span
      className={cn(
        "inline-flex max-w-full shrink-0 items-center truncate rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium",
        missing ? WARNING_TEXT : "text-muted-foreground",
      )}
    >
      {missing ? "Missing" : roleLabel(role)}
    </span>
  );
}

/**
 * One member on the team's page: the face, the name, the role, who it reports
 * to, then its title and summary. Pressing it opens the member's sheet; its
 * `...` menu, and a right-click, hold the same actions. A member whose agent
 * is not in the project on screen carries a tag with Add, which adds that one
 * agent; one whose agent is gone says so.
 */
export function MemberRow({
  member,
  agent,
  reportsToName,
  project,
  adding,
  anyAdding,
  onOpen,
  onAddToProject,
  onRemove,
}: {
  member: TeamMember;
  agent: MemberAgent;
  /** The name of the member it reports to, when it reports to one. */
  reportsToName: string | null;
  /** The project the members are checked against, when they are. */
  project: string | null;
  /** This member's agent is being added to the project. */
  adding: boolean;
  /** Some agent is being added: one add at a time, so every Add waits. */
  anyAdding: boolean;
  onOpen: () => void;
  onAddToProject: () => void;
  onRemove: () => void;
}) {
  const navigate = useNavigate();
  const nameId = useId();
  const detailsId = useId();
  const missing = agent.kind === "missing";
  const outside = project !== null && memberOutsideProject(member, agent);
  const actions: RowAction[] = [
    { key: "edit", label: "Edit member", icon: Pencil, onSelect: onOpen },
    ...(agent.kind === "agent"
      ? [{ key: "open", label: "Open agent", icon: FolderOpen, onSelect: () => navigate(`/agents/${encodeURIComponent(member.agentId)}`) }]
      : []),
    ...(outside ? [{ key: "add", label: `Add to ${project}`, icon: Plus, disabled: anyAdding, onSelect: onAddToProject }] : []),
    { key: "remove", label: "Remove from team", icon: UserMinus, destructive: true, separatorBefore: true, onSelect: onRemove },
  ];
  const details = missing ? "This agent no longer exists." : [member.title, member.summary].filter(Boolean).join(" · ");

  return (
    <RowActionsContextMenu items={actions}>
      <li data-team-member-row={member.agentId} className={cn("px-2 py-1.5", MODEL_ROW_HOVER_FILL)}>
        <div className="flex items-start gap-1">
          <button
            type="button"
            data-member-open
            aria-labelledby={nameId}
            aria-describedby={detailsId}
            onClick={onOpen}
            className="flex min-h-11 min-w-0 flex-1 items-start gap-3 rounded-lg px-2 py-1.5 text-left"
          >
            <MemberFace agent={agent} shape="round" className="mt-0.5 h-9 w-9" />
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span id={nameId} className="truncate text-sm font-medium text-foreground">{agent.name}</span>
                <RoleChip role={member.role} missing={missing} />
                {reportsToName ? <span className="text-xs text-muted-foreground">Reports to {reportsToName}</span> : null}
              </span>
              <span id={detailsId} className={cn("mt-0.5 block text-xs text-muted-foreground", !missing && "line-clamp-2")}>
                {details}
              </span>
            </span>
          </button>
          <RowActionsDropdown items={actions} ariaLabel={`${agent.name} actions`} align="end" sheetTitle={agent.name} triggerClassName="mt-1.5" />
        </div>
        {outside ? (
          <p className={cn("ml-14 flex flex-wrap items-center gap-x-2 gap-y-1 pb-1.5 text-xs", WARNING_TEXT)} data-team-member-warning>
            <AlertTriangle aria-hidden className="h-3.5 w-3.5 shrink-0" />
            <span>Not in {project}</span>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-11 gap-1.5 text-xs sm:h-7"
              disabled={anyAdding}
              onClick={onAddToProject}
            >
              {adding ? <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" /> : null}
              {/* The visible word leads the name (WCAG 2.5.3); who and where follow for a screen reader. */}
              Add<span className="sr-only"> {agent.name} to {project}</span>
            </Button>
          </p>
        ) : null}
      </li>
    </RowActionsContextMenu>
  );
}
