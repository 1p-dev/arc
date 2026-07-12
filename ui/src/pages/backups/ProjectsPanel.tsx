import { useState } from "react";
import { DatabaseBackup } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useBackupApi } from "@/gateway/backupApi";
import { ExportsList, categoryOf, runCreateExport } from "./ExportsList";

export default function ProjectsPanel() {
  const api = useBackupApi();
  const [creating, setCreating] = useState(false);

  const create = async () => {
    setCreating(true);
    try {
      await runCreateExport(api, { projects: "all" }, {
        includeDependencies: false,
        includeWorkspaceFiles: false,
        includeSecrets: false,
      });
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="space-y-6">
      <Card className="rounded-lg border-border shadow-sm p-4 sm:p-6">
        <h2 className="text-lg font-semibold mb-1">Export projects</h2>
        <p className="text-xs text-muted-foreground mb-5">
          Back up every project, its entity memberships, and chat assignments from easy.db.
          Import restores the Projects tables transactionally without replacing other Easy data.
        </p>
        <Button onClick={create} disabled={creating}>
          <DatabaseBackup className="w-4 h-4" />
          {creating ? "Starting…" : "Create Projects export"}
        </Button>
      </Card>
      <ExportsList filter={(record) => categoryOf(record.selection) === "projects"} />
    </div>
  );
}
