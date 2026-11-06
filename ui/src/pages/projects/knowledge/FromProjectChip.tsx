import { Badge } from "@/components/ui/badge";
import type { ContextConnectionFromProject } from "@/gateway/contextConnectionsApi";

/**
 * "From <Project>" on a row the project gets from a level above, naming the
 * nearest level that connects the item itself. Never "Inherited": that badge
 * already means Global (private-repo/1p/plans/projects/sections/07-project-parents.md, U2).
 */
export function FromProjectChip({ fromProject }: { fromProject: Pick<ContextConnectionFromProject, "projectName"> }) {
  return (
    <Badge variant="info" className="text-[10px]" data-testid="from-project-chip">
      From {fromProject.projectName}
    </Badge>
  );
}
