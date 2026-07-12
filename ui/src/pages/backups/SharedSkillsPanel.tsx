import { useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { useBackupApi, type Selection } from "@/gateway/backupApi";
import { CandidatePicker, ExportsList, Part, Section, categoryOf, runCreateExport } from "./ExportsList";

const GLOBAL_SCOPE = { kind: "global" } as const;

export default function SharedSkillsPanel() {
  const api = useBackupApi();
  const [skills, setSkills] = useState<Set<string>>(new Set());
  const [notes, setNotes] = useState<Set<string>>(new Set());
  const [secrets, setSecrets] = useState(false);
  const [creating, setCreating] = useState(false);

  const total = skills.size + notes.size;

  const create = async () => {
    if (total === 0) {
      toast.error("Select at least one skill or system note");
      return;
    }
    setCreating(true);
    try {
      const selection: Selection = {};
      if (skills.size) selection.skills = [...skills];
      if (notes.size) selection.systemNotes = [...notes];
      await runCreateExport(api, GLOBAL_SCOPE, selection, {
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
        <h2 className="text-lg font-semibold mb-1">Export skills</h2>
        <p className="text-xs text-muted-foreground mb-4">
          Your shared custom skills (one library, shared across all agents) and your system notes — the
          refinements you've saved onto the built-in system skills. The built-in skills themselves are
          never exported.
        </p>
        <div className="space-y-4">
          <Section title="Shared skills">
            <CandidatePicker
              type="skill"
              scope={GLOBAL_SCOPE}
              selected={skills}
              onChange={setSkills}
              emptyLabel="No shared custom skills yet."
            />
          </Section>
          <Section title="System notes">
            <CandidatePicker
              type="systemNote"
              scope={GLOBAL_SCOPE}
              selected={notes}
              onChange={setNotes}
              emptyLabel="No refinements saved onto system skills yet."
            />
          </Section>
        </div>
        <Separator className="my-4" />
        <Part
          label="Secrets"
          sub="credentials & API keys, in plain text — use with caution"
          checked={secrets}
          onChange={setSecrets}
          danger
        />
        <Button className="mt-5" onClick={create} disabled={total === 0 || creating}>
          <Plus className="w-4 h-4" />
          {creating ? "Starting…" : "Create export"}
        </Button>
      </Card>
      <ExportsList filter={(r) => categoryOf(r.selection) === "sharedSkills"} />
    </div>
  );
}
