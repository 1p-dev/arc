import { useContext } from "react";
import { AlertTriangle, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { GatewayContext } from "@/gateway/store";
import { allowedDangerousActions } from "@/lib/agent-detail-policy";

/**
 * What the Dangerous section offers one agent: Make main agent, Delete this
 * agent, or, for an agent that may do neither or only one, a line that says
 * why. An action the agent cannot take is not drawn at all
 * (`allowedDangerousActions` decides, and the gateway refuses the same cases).
 */
export function AgentDangerousActions({
  agent,
  name,
  onDelete,
}: {
  agent: { id: string; tags?: readonly string[]; sandbox?: boolean; isDefault?: boolean };
  name: string;
  onDelete: () => void;
}) {
  const gw = useContext(GatewayContext);
  const allowed = allowedDangerousActions(agent);

  const makeMain = async () => {
    try {
      const res = await gw.request("agent.setDefault", { agentId: agent.id });
      if (res.ok) {
        toast.success(`${name} is now the main agent.`);
      } else {
        toast.error(res.error?.message || (res.payload as { message?: string })?.message || "Failed to set the main agent.");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to set the main agent.");
    }
  };

  return (
    <>
      {allowed.note && <p className="max-w-2xl text-sm text-muted-foreground">{allowed.note}</p>}

      {allowed.makeMain && (
        <section aria-labelledby="agent-make-main-heading" className="space-y-1">
          <h3 id="agent-make-main-heading" className="text-base font-semibold text-foreground">Make main agent</h3>
          <p className="max-w-2xl pb-2 text-sm text-muted-foreground">
            Sends the main chat, and messages that name no agent, to this agent. Useful for a coordinator that hands work to other agents. There is one main agent at a time.
          </p>
          <Button type="button" size="sm" className="h-8 text-xs" onClick={() => void makeMain()}>
            Make {name} the main agent
          </Button>
        </section>
      )}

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
