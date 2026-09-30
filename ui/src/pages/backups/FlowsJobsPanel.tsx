import { useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { CandidateList } from "./CandidateList";
import { ExportsList, Part, Section, SecretsOption, useSectionExport } from "./ExportsList";
import { EMPTY_PASSPHRASE } from "./PassphraseFields";
import { ProjectScopePicker, useProjectExportScope, useScopedSelection } from "./ProjectScopePicker";
import { isEmptySelection } from "./selection";

export default function FlowsJobsPanel() {
  const [scope, setScope] = useProjectExportScope();
  const [flows, setFlows] = useScopedSelection(scope);
  const [jobs, setJobs] = useScopedSelection(scope);
  const [deps, setDeps] = useState(true);
  const [secrets, setSecrets] = useState(false);
  const [passphrase, setPassphrase] = useState(EMPTY_PASSPHRASE);
  const [reloadKey, setReloadKey] = useState(0);
  const exporter = useSectionExport(() => setReloadKey((key) => key + 1));

  const nothing = isEmptySelection(flows, null) && isEmptySelection(jobs, null);
  const create = () =>
    exporter.create(
      scope,
      { flows, jobs },
      { includeDependencies: deps, includeWorkspaceFiles: false, includeSecrets: secrets, skipOnError: true },
      passphrase,
    );

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <h2 className="mb-1 text-lg font-semibold">Export flows and jobs</h2>
        <p className="mb-4 text-xs text-muted-foreground">
          Pick flows and jobs to export; flow providers come with the flows that use them. Flow source travels with its build so triggers survive the round trip.
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <div className="space-y-4">
          <Section title="Flows">
            <CandidateList type="flow" scope={scope} selection={flows} onChange={setFlows} label="Flows" emptyLabel="This project has no flows." />
          </Section>
          <Section title="Jobs">
            <CandidateList type="job" scope={scope} selection={jobs} onChange={setJobs} label="Jobs" emptyLabel="This project has no jobs." />
          </Section>
        </div>
        <Separator className="my-4" />
        <div className="mb-5 space-y-2.5">
          <Part label="Include dependencies" sub="pull in linked workspaces and sub-flows (recommended)" checked={deps} onChange={setDeps} />
          <SecretsOption checked={secrets} onChange={setSecrets} passphrase={passphrase} onPassphraseChange={setPassphrase} />
        </div>
        <Button onClick={() => void create()} disabled={nothing || exporter.creating}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {exporter.creating ? "Starting…" : "Create export"}
        </Button>
        {exporter.passwordDialog}
      </div>
      <ExportsList section="flowsJobs" reloadKey={reloadKey} />
    </div>
  );
}
