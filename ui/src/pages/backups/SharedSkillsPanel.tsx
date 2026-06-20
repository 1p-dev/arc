import { useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { useBackupApi } from "@/gateway/backupApi";
import { CandidatePicker, ExportsList, Part, categoryOf, runCreateExport } from "./ExportsList";

export default function SharedSkillsPanel() {
  const api = useBackupApi();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [secrets, setSecrets] = useState(false);
  const [creating, setCreating] = useState(false);

  const create = async () => {
    if (selected.size === 0) {
      toast.error("Select at least one skill");
      return;
    }
    setCreating(true);
    try {
      await runCreateExport(api, { skills: [...selected] }, {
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
        <h2 className="text-lg font-semibold mb-1">Export shared skills</h2>
        <p className="text-xs text-muted-foreground mb-4">
          Your shared custom skills (everything in custom-skills, shared across agents). The built-in
          system skills are never exported.
        </p>
        <CandidatePicker
          type="skill"
          selected={selected}
          onChange={setSelected}
          emptyLabel="No shared custom skills yet."
        />
        <Separator className="my-4" />
        <Part
          label="Secrets"
          sub="credentials & API keys, in plain text — use with caution"
          checked={secrets}
          onChange={setSecrets}
          danger
        />
        <Button className="mt-5" onClick={create} disabled={selected.size === 0 || creating}>
          <Plus className="w-4 h-4" />
          {creating ? "Starting…" : "Create export"}
        </Button>
      </Card>
      <ExportsList filter={(r) => categoryOf(r.selection) === "sharedSkills"} />
    </div>
  );
}
