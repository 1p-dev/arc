import { useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { useBackupApi, type Selection } from "@/gateway/backupApi";
import { CandidatePicker, ExportsList, Part, categoryOf, runCreateExport } from "./ExportsList";
import { ProjectScopePicker, useProjectExportScope, useScopedSelection } from "./ProjectScopePicker";

export default function AgentExportPanel() {
  const api = useBackupApi();
  const [scope, setScope] = useProjectExportScope();
  const [selected, setSelected] = useScopedSelection(scope);
  const [agentSkills, setAgentSkills] = useState(true);
  const [wsFiles, setWsFiles] = useState(false);
  const [secrets, setSecrets] = useState(false);
  const [creating, setCreating] = useState(false);

  const create = async () => {
    if (selected.size === 0) {
      toast.error("Select at least one agent");
      return;
    }
    setCreating(true);
    try {
      const selection: Selection = { agents: [...selected] };
      await runCreateExport(api, scope, selection, {
        // Agents are self-contained — config + workspace row travel inline.
        includeDependencies: false,
        includeWorkspaceFiles: wsFiles,
        includeSecrets: secrets,
        includeAgentSkills: agentSkills,
        skipOnError: true,
      });
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="space-y-6">
      <Card className="rounded-lg border-border shadow-sm p-4 sm:p-6">
        <h2 className="text-lg font-semibold mb-1">Export agents</h2>
        <p className="text-xs text-muted-foreground mb-4">
          Pick agents and choose what to include. The agent's config (profile + workspace row) is always
          part of the export.
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <CandidatePicker
          type="agent"
          scope={scope}
          selected={selected}
          onChange={setSelected}
          emptyLabel="This project has no exportable agents."
        />
        <Separator className="my-4" />
        <div className="space-y-2.5 mb-5">
          <Part label="Config" sub="agent profile + workspace row (always included)" checked disabled />
          <Part
            label="Agent skills"
            sub="the agent's own skills (its workspace skills folder)"
            checked={agentSkills}
            onChange={setAgentSkills}
          />
          <Part
            label="Workspace files"
            sub="the agent's working files (may be large)"
            checked={wsFiles}
            onChange={setWsFiles}
          />
          <Part
            label="Secrets"
            sub="credentials & API keys, in plain text — use with caution"
            checked={secrets}
            onChange={setSecrets}
            danger
          />
        </div>
        <Button onClick={create} disabled={selected.size === 0 || creating}>
          <Plus className="w-4 h-4" />
          {creating ? "Starting…" : "Create export"}
        </Button>
      </Card>
      <ExportsList filter={(r) => categoryOf(r.selection) === "agents"} />
    </div>
  );
}
