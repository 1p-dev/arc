import { useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { useBackupApi } from "@/gateway/backupApi";
import { CandidatePicker, ExportsList, Part, categoryOf, runCreateExport } from "./ExportsList";

export default function WorkspacesPanel() {
  const api = useBackupApi();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [files, setFiles] = useState(true);
  const [secrets, setSecrets] = useState(false);
  const [creating, setCreating] = useState(false);

  const create = async () => {
    if (selected.size === 0) {
      toast.error("Select at least one workspace");
      return;
    }
    setCreating(true);
    try {
      await runCreateExport(api, { workspaces: [...selected] }, {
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
        <CandidatePicker
          type="workspace"
          selected={selected}
          onChange={setSelected}
          emptyLabel="No workspaces found."
        />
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
        <Button onClick={create} disabled={selected.size === 0 || creating}>
          <Plus className="w-4 h-4" />
          {creating ? "Starting…" : "Create export"}
        </Button>
      </Card>
      <ExportsList filter={(r) => categoryOf(r.selection) === "workspaces"} />
    </div>
  );
}
