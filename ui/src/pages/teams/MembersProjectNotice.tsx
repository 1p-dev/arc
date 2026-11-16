import { AlertTriangle, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { listNames } from "./team-members";
import type { AgentToAdd } from "./useAddAgentToProject";

/** Who is outside, as the notice says it: up to three by name, more by count. */
function whoIsOutside(agents: readonly AgentToAdd[], project: string): string {
  if (agents.length > 3) return `${agents.length} members are not in ${project}`;
  return `${listNames(agents.map((agent) => agent.name))} ${agents.length === 1 ? "is" : "are"} not in ${project}`;
}

function addLabel(agents: readonly AgentToAdd[], project: string): string {
  if (agents.length === 1) return `Add ${agents[0].name} to ${project}`;
  if (agents.length === 2) return `Add both to ${project}`;
  return `Add ${agents.length} agents to ${project}`;
}

/**
 * The one warning above the members when some of their agents are not in the
 * project on screen: who, why it matters, and what adding brings, with one
 * press that adds them all in one call. Putting the team in a project does
 * not add its agents (operator, 2026-11-12); this is where they are added.
 */
export function MembersProjectNotice({
  outside,
  project,
  adding,
  onAdd,
}: {
  outside: readonly AgentToAdd[];
  project: string;
  adding: boolean;
  onAdd: () => void;
}) {
  if (outside.length === 0) return null;
  return (
    <Notice tone="warning" accent className="w-full" data-team-project-notice>
      <AlertTriangle aria-hidden />
      <NoticeText>
        {whoIsOutside(outside, project)}, so Player One won't pick {outside.length === 1 ? "it" : "them"} for work handed off there. Adding an
        agent brings its main Memory Space and its own Workspace.
      </NoticeText>
      <NoticeEnd>
        <Button type="button" size="sm" variant="secondary" className="h-11 gap-1.5 text-xs sm:h-8" disabled={adding} onClick={onAdd}>
          {adding ? <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" /> : null}
          {addLabel(outside, project)}
        </Button>
      </NoticeEnd>
    </Notice>
  );
}
