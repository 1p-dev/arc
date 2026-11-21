import { AlertTriangle, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { allowedDangerousActions } from "@/lib/agent-detail-policy";

/**
 * What the Dangerous section offers one agent: Delete this agent, or, for the
 * main agent and a system agent, a line that says why not. An action the agent
 * cannot take is not drawn at all (`allowedDangerousActions` decides, and the
 * gateway refuses the same cases).
 */
export function AgentDangerousActions({
  agent,
  onDelete,
}: {
  agent: { id: string; isDefault?: boolean; harness?: { id: string } };
  onDelete: () => void;
}) {
  const allowed = allowedDangerousActions(agent);

  return (
    <>
      {allowed.note && <p className="max-w-2xl text-sm text-muted-foreground">{allowed.note}</p>}

      {allowed.delete && (
        <Notice tone="danger" accent>
          <AlertTriangle aria-hidden="true" />
          <NoticeTitle><h3>Danger zone</h3></NoticeTitle>
          <NoticeText>
            Permanently delete this agent, its workspaces, sessions, Fold project, and connected cloud storage. This action cannot be undone.
          </NoticeText>
          <div className="mt-3">
            <Button type="button" variant="destructive" size="sm" className="h-8 gap-1.5 text-xs" onClick={onDelete}>
              <Trash2 className="h-3.5 w-3.5" />
              Delete this agent
            </Button>
          </div>
        </Notice>
      )}
    </>
  );
}
