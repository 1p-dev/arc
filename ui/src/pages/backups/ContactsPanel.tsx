import { useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { useBackupApi } from "@/gateway/backupApi";
import { CandidatePicker, ExportsList, Part, categoryOf, runCreateExport } from "./ExportsList";
import { ProjectScopePicker, useProjectExportScope, useScopedSelection } from "./ProjectScopePicker";

export default function ContactsPanel() {
  const api = useBackupApi();
  const [scope, setScope] = useProjectExportScope();
  const [selected, setSelected] = useScopedSelection(scope);
  const [secrets, setSecrets] = useState(false);
  const [creating, setCreating] = useState(false);

  const create = async () => {
    if (selected.size === 0) {
      toast.error("Select at least one contact list");
      return;
    }
    setCreating(true);
    try {
      await runCreateExport(api, scope, { contactLists: [...selected] }, {
        includeDependencies: false,
        includeWorkspaceFiles: false,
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
        <h2 className="text-lg font-semibold mb-1">Export contact lists</h2>
        <p className="text-xs text-muted-foreground mb-4">
          Each list travels with all of its contacts and channel addresses. Provider authentication and
          account credentials remain target-owned.
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <CandidatePicker
          type="contactList"
          scope={scope}
          selected={selected}
          onChange={setSelected}
          emptyLabel="This project has no contact lists."
        />
        <Separator className="my-4" />
        <Part
          label="Secret-labelled metadata"
          sub="ordinary contact addresses always travel"
          checked={secrets}
          onChange={setSecrets}
          danger
        />
        <Button className="mt-5" onClick={create} disabled={selected.size === 0 || creating}>
          <Plus className="w-4 h-4" />
          {creating ? "Starting…" : "Create export"}
        </Button>
      </Card>
      <ExportsList filter={(record) => categoryOf(record.selection) === "contacts"} />
    </div>
  );
}
