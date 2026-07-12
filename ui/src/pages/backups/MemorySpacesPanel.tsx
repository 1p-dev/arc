import { useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { useBackupApi } from "@/gateway/backupApi";
import { CandidatePicker, ExportsList, Part, categoryOf, runCreateExport } from "./ExportsList";
import { ProjectScopePicker, useProjectExportScope, useScopedSelection } from "./ProjectScopePicker";

export default function MemorySpacesPanel() {
  const api = useBackupApi();
  const [scope, setScope] = useProjectExportScope();
  const [selected, setSelected] = useScopedSelection(scope);
  const [creating, setCreating] = useState(false);

  const create = async () => {
    if (selected.size === 0) {
      toast.error("Select at least one Memory Space");
      return;
    }
    setCreating(true);
    try {
      await runCreateExport(api, scope, { memorySystems: [...selected] }, {
        includeDependencies: true,
        includeWorkspaceFiles: false,
        includeSecrets: false,
        skipOnError: true,
      });
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="space-y-6">
      <Card className="rounded-lg border-border shadow-sm p-4 sm:p-6">
        <h2 className="text-lg font-semibold mb-1">Export Memory Spaces</h2>
        <p className="text-xs text-muted-foreground mb-4">
          Export registered Memory Spaces with their contracts, settings, access rules and durable
          content. Required workspace definitions are added automatically; caches and Fold credentials
          do not travel.
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <CandidatePicker
          type="memorySystem"
          scope={scope}
          selected={selected}
          onChange={setSelected}
          emptyLabel="This project has no Memory Spaces."
        />
        <Separator className="my-4" />
        <div className="mb-5">
          <Part
            label="Memory Space content"
            sub="contracts, settings, access rules and durable memory"
            checked
            disabled
          />
        </div>
        <Button onClick={create} disabled={selected.size === 0 || creating}>
          <Plus className="w-4 h-4" />
          {creating ? "Starting…" : "Create Memory Space export"}
        </Button>
      </Card>
      <ExportsList filter={(record) => categoryOf(record.selection) === "memorySpaces"} />
    </div>
  );
}
