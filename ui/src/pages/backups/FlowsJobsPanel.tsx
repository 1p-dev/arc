import { useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { useBackupApi, type Selection } from "@/gateway/backupApi";
import { CandidatePicker, ExportsList, Part, Section, categoryOf, runCreateExport } from "./ExportsList";
import { ProjectScopePicker, useProjectExportScope, useScopedSelection } from "./ProjectScopePicker";

export default function FlowsJobsPanel() {
  const api = useBackupApi();
  const [scope, setScope] = useProjectExportScope();
  const [flows, setFlows] = useScopedSelection(scope);
  const [jobs, setJobs] = useScopedSelection(scope);
  const [deps, setDeps] = useState(true);
  const [secrets, setSecrets] = useState(false);
  const [creating, setCreating] = useState(false);

  const total = flows.size + jobs.size;

  const create = async () => {
    if (total === 0) {
      toast.error("Select at least one flow or job");
      return;
    }
    setCreating(true);
    try {
      const selection: Selection = {};
      if (flows.size) selection.flows = [...flows];
      if (jobs.size) selection.jobs = [...jobs];
      await runCreateExport(api, scope, selection, {
        includeDependencies: deps,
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
        <h2 className="text-lg font-semibold mb-1">Export flows &amp; jobs</h2>
        <p className="text-xs text-muted-foreground mb-4">
          Pick flows, jobs, and flow providers to export. Flow source travels with its build so triggers
          survive the round trip.
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <div className="space-y-4">
          <Section title="Flows">
            <CandidatePicker type="flow" scope={scope} selected={flows} onChange={setFlows} emptyLabel="This project has no flows." />
          </Section>
          <Section title="Jobs">
            <CandidatePicker type="job" scope={scope} selected={jobs} onChange={setJobs} emptyLabel="This project has no jobs." />
          </Section>
        </div>
        <Separator className="my-4" />
        <div className="space-y-2.5 mb-5">
          <Part
            label="Include dependencies"
            sub="pull in linked workspaces / sub-flows (recommended)"
            checked={deps}
            onChange={setDeps}
          />
          <Part
            label="Secrets"
            sub="credentials & API keys, in plain text — use with caution"
            checked={secrets}
            onChange={setSecrets}
            danger
          />
        </div>
        <Button onClick={create} disabled={total === 0 || creating}>
          <Plus className="w-4 h-4" />
          {creating ? "Starting…" : "Create export"}
        </Button>
      </Card>
      <ExportsList filter={(r) => categoryOf(r.selection) === "flowsJobs"} />
    </div>
  );
}
