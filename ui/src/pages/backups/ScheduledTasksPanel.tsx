import { useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CandidateList } from "./CandidateList";
import { ExportsList, useSectionExport } from "./ExportsList";
import { ProjectScopePicker, useProjectExportScope, useScopedSelection } from "./ProjectScopePicker";
import { isEmptySelection } from "./selection";

export default function ScheduledTasksPanel() {
  const [scope, setScope] = useProjectExportScope();
  const [selected, setSelected] = useScopedSelection(scope);
  const [reloadKey, setReloadKey] = useState(0);
  const exporter = useSectionExport(() => setReloadKey((key) => key + 1));

  const create = () =>
    exporter.create(scope, { scheduledTasks: selected }, {
      includeDependencies: true,
      includeWorkspaceFiles: false,
      includeSecrets: false,
      skipOnError: true,
    });

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <h2 className="mb-1 text-lg font-semibold">Export Scheduled Tasks</h2>
        <p className="mb-4 text-xs text-muted-foreground">
          Definitions and durable attempt state travel. Next-run calculations are rebuilt, and source delivery accounts are disconnected on import.
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <CandidateList
          type="scheduledTask"
          scope={scope}
          selection={selected}
          onChange={setSelected}
          label="Scheduled Tasks"
          emptyLabel="This project has no Scheduled Tasks."
        />
        <Button className="mt-5" onClick={() => void create()} disabled={isEmptySelection(selected, null) || exporter.creating}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {exporter.creating ? "Starting…" : "Create export"}
        </Button>
        {exporter.passwordDialog}
      </div>
      <ExportsList section="scheduledTasks" reloadKey={reloadKey} />
    </div>
  );
}
