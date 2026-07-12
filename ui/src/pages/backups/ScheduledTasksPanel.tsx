import { useState } from "react";
import { Clock3, Plus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CandidatePicker, ExportsList, categoryOf, runCreateExport } from "./ExportsList";
import { ProjectScopePicker, useProjectExportScope, useScopedSelection } from "./ProjectScopePicker";
import { useBackupApi } from "@/gateway/backupApi";

export default function ScheduledTasksPanel() {
  const api = useBackupApi();
  const [scope, setScope] = useProjectExportScope();
  const [selected, setSelected] = useScopedSelection(scope);
  const [creating, setCreating] = useState(false);

  const create = async () => {
    if (selected.size === 0) {
      toast.error("Select at least one Scheduled Task");
      return;
    }
    setCreating(true);
    try {
      await runCreateExport(api, scope, { scheduledTasks: [...selected] }, {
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
        <h2 className="text-lg font-semibold mb-1">Export Scheduled Tasks</h2>
        <p className="text-xs text-muted-foreground mb-4">
          Definitions and durable attempt state travel. Next-run calculations are rebuilt, and source
          delivery accounts are disconnected on import.
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <CandidatePicker
          type="scheduledTask"
          scope={scope}
          selected={selected}
          onChange={setSelected}
          emptyLabel="This project has no Scheduled Tasks."
        />
        <Button className="mt-5" onClick={create} disabled={selected.size === 0 || creating}>
          {creating ? <Clock3 className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
          {creating ? "Starting…" : "Create export"}
        </Button>
      </Card>
      <ExportsList filter={(record) => categoryOf(record.selection) === "scheduledTasks"} />
    </div>
  );
}
