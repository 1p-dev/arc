import { useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { useBackupApi } from "@/gateway/backupApi";
import { CandidatePicker, ExportsList, Part, categoryOf, runCreateExport } from "./ExportsList";
import { ProjectScopePicker, useProjectExportScope, useScopedSelection } from "./ProjectScopePicker";

export default function WorkspacesPanel() {
  const api = useBackupApi();
  const [scope, setScope] = useProjectExportScope();
  const [selected, setSelected] = useScopedSelection(scope);
  const [memories, setMemories] = useScopedSelection(scope);
  const [files, setFiles] = useState(true);
  const [secrets, setSecrets] = useState(false);
  const [creating, setCreating] = useState(false);

  const create = async () => {
    if (selected.size + memories.size === 0) {
      toast.error("Select at least one workspace or Memory Space");
      return;
    }
    setCreating(true);
    try {
      await runCreateExport(api, scope, {
        ...(selected.size > 0 ? { workspaces: [...selected] } : {}),
        ...(memories.size > 0 ? { memorySystems: [...memories] } : {}),
      }, {
        includeDependencies: false,
        includeWorkspaceFiles: files,
        includeSecrets: secrets,
        skipOnError: true,
      });
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="space-y-6">
      <Card className="rounded-lg border-border shadow-sm p-4 sm:p-6">
        <h2 className="text-lg font-semibold mb-1">Export workspaces</h2>
        <p className="text-xs text-muted-foreground mb-4">
          The workspace record always travels. Add its files to include the working tree (may be large).
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <CandidatePicker
          type="workspace"
          scope={scope}
          selected={selected}
          onChange={setSelected}
          emptyLabel="This project has no workspaces."
        />
        <div className="mt-4">
          <div className="text-xs font-medium uppercase tracking-wider text-muted-foreground mb-1.5">
            Memory Spaces
          </div>
          <CandidatePicker
            type="memorySystem"
            scope={scope}
            selected={memories}
            onChange={setMemories}
            emptyLabel="This project has no Memory Spaces."
          />
        </div>
        <Separator className="my-4" />
        <div className="space-y-2.5 mb-5">
          <Part
            label="Workspace files"
            sub="the working tree under the workspace (may be large)"
            checked={files}
            onChange={setFiles}
          />
          <Part
            label="Secrets"
            sub="credentials & API keys, in plain text — use with caution"
            checked={secrets}
            onChange={setSecrets}
            danger
          />
        </div>
        <Button onClick={create} disabled={selected.size + memories.size === 0 || creating}>
          <Plus className="w-4 h-4" />
          {creating ? "Starting…" : "Create export"}
        </Button>
      </Card>
      <ExportsList filter={(r) => categoryOf(r.selection) === "workspaces"} />
    </div>
  );
}
