import { useCallback, useContext, useEffect, useState } from "react";
import { Loader2, Save } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { GatewayContext } from "@/gateway/store";
import type { AgentProfile } from "@/monitors/agents";
import { agentsMonitor } from "@/monitors/instances";

/**
 * What the agent is best at and what to keep from it, which the coordinator
 * reads to pick an agent for each task. Under Info, beside the agent's Role
 * and Agents files, since it describes the agent rather than its skills
 * (operator, 2026-11-11).
 */
export function AgentStrengthsEditor({ agentId, agentProfile }: { agentId: string; agentProfile?: AgentProfile }) {
  const gw = useContext(GatewayContext);
  const [strengths, setStrengths] = useState(agentProfile?.strengths ?? "");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (agentProfile) {
      setStrengths(agentProfile.strengths);
      setDirty(false);
    }
  }, [agentProfile]);

  const save = useCallback(async () => {
    setSaving(true);
    try {
      const res = await gw.request("agent.profile.update", { agentId, strengths });
      if (!res.ok) throw new Error("Failed to save");
      setDirty(false);
      agentsMonitor.refresh();
      toast.success("Strengths saved");
    } catch (err) {
      toast.error(`Failed to save: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  }, [gw, agentId, strengths]);

  if (!agentProfile) {
    return <p className="py-8 text-center text-sm text-muted-foreground">No profile available for this agent.</p>;
  }

  return (
    <div className="max-w-2xl space-y-4">
      <div>
        <h3 className="mb-1.5 text-sm font-medium text-foreground">Agent strengths</h3>
        <p className="mb-3 text-xs text-muted-foreground">
          Describe what this agent is best at and what to avoid assigning to it. The coordinator reads this to decide which agent gets each task.
        </p>
        <textarea
          value={strengths}
          onChange={(e) => { setStrengths(e.target.value); setDirty(true); }}
          rows={6}
          aria-label="Agent strengths"
          className="w-full resize-y rounded-lg border border-input bg-card px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground"
          placeholder="e.g. Writing, reviewing, and refactoring code. Test creation, debugging, and architecture decisions. Avoid document writing and visual design tasks."
        />
        <div className="mt-2 flex items-center gap-3">
          {dirty ? (
            <Button type="button" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => void save()} disabled={saving}>
              {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
              Save
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
