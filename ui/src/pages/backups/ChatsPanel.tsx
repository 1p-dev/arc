import { useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { useBackupApi } from "@/gateway/backupApi";
import { CandidatePicker, ExportsList, Part, categoryOf, runCreateExport } from "./ExportsList";
import { ProjectScopePicker, useProjectExportScope, useScopedSelection } from "./ProjectScopePicker";

export default function ChatsPanel() {
  const api = useBackupApi();
  const [scope, setScope] = useProjectExportScope();
  const [selected, setSelected] = useScopedSelection(scope);
  const [secrets, setSecrets] = useState(false);
  const [creating, setCreating] = useState(false);

  const create = async () => {
    if (selected.size === 0) {
      toast.error("Select at least one chat");
      return;
    }
    setCreating(true);
    try {
      await runCreateExport(api, scope, { chats: [...selected] }, {
        includeDependencies: true,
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
      <div className="space-y-4">
        <h2 className="text-lg font-semibold mb-1">Export chats</h2>
        <p className="text-xs text-muted-foreground mb-4">
          A chat travels with its whole conversation, the files uploaded into it, and the agent and
          subagent runs it is linked to. Where it was sent from does not: a chat that came in over a
          channel arrives on the other side as a web chat, because provider accounts stay with the
          installation that owns them.
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <CandidatePicker
          type="chat"
          scope={scope}
          selected={selected}
          onChange={setSelected}
          emptyLabel="This project has no chats."
        />
        <Separator className="my-4" />
        <Part
          label="Secret-labelled metadata"
          sub="without this, anything token-shaped in the conversation is masked"
          checked={secrets}
          onChange={setSecrets}
          danger
        />
        <Button className="mt-5" onClick={create} disabled={selected.size === 0 || creating}>
          <Plus className="w-4 h-4" />
          {creating ? "Starting…" : "Create export"}
        </Button>
      </div>
      <ExportsList filter={(record) => categoryOf(record.selection) === "chats"} />
    </div>
  );
}
