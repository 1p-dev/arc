import { useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { CandidateList } from "./CandidateList";
import { ExportsList, Part, SecretsOption, useSectionExport } from "./ExportsList";
import { EMPTY_PASSPHRASE } from "./PassphraseFields";
import { ProjectScopePicker, useProjectExportScope, useScopedSelection } from "./ProjectScopePicker";
import { isEmptySelection } from "./selection";

export default function AgentExportPanel() {
  const [scope, setScope] = useProjectExportScope();
  const [selected, setSelected] = useScopedSelection(scope);
  const [agentSkills, setAgentSkills] = useState(true);
  const [wsFiles, setWsFiles] = useState(false);
  const [secrets, setSecrets] = useState(false);
  const [passphrase, setPassphrase] = useState(EMPTY_PASSPHRASE);
  const [reloadKey, setReloadKey] = useState(0);
  const exporter = useSectionExport(() => setReloadKey((key) => key + 1));

  const create = () =>
    exporter.create(
      scope,
      { agents: selected },
      {
        // Agents are self-contained: config and workspace row travel inline.
        includeDependencies: false,
        includeWorkspaceFiles: wsFiles,
        includeSecrets: secrets,
        includeAgentSkills: agentSkills,
        skipOnError: true,
      },
      passphrase,
    );

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <h2 className="mb-1 text-lg font-semibold">Export agents</h2>
        <p className="mb-4 text-xs text-muted-foreground">
          Pick agents and choose what to include. What defines an agent always travels: its registration, its profile, its role and instructions, its avatar and its Workspace record.
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <CandidateList
          type="agent"
          scope={scope}
          selection={selected}
          onChange={setSelected}
          label="Agents"
          emptyLabel="This project has no exportable agents."
        />
        <Separator className="my-4" />
        <div className="mb-5 space-y-2.5">
          <Part label="Definition" sub="registration, profile, role, instructions, avatar and Workspace record (always included)" checked disabled />
          <Part label="Agent skills" sub="the agent's own skills (its workspace skills folder)" checked={agentSkills} onChange={setAgentSkills} />
          <Part label="Workspace files" sub="the agent's working files, everything else in its workspace (may be large)" checked={wsFiles} onChange={setWsFiles} />
          <SecretsOption checked={secrets} onChange={setSecrets} passphrase={passphrase} onPassphraseChange={setPassphrase} />
        </div>
        <Button onClick={() => void create()} disabled={isEmptySelection(selected, null) || exporter.creating}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {exporter.creating ? "Starting…" : "Create export"}
        </Button>
        {exporter.passwordDialog}
      </div>
      <ExportsList section="agents" reloadKey={reloadKey} />
    </div>
  );
}
