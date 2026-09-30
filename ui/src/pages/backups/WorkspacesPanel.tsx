import { useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { CandidateList } from "./CandidateList";
import { ExportsList, Part, SecretsOption, useSectionExport } from "./ExportsList";
import { EMPTY_PASSPHRASE } from "./PassphraseFields";
import { ProjectScopePicker, useProjectExportScope, useScopedSelection } from "./ProjectScopePicker";
import { isEmptySelection } from "./selection";

export default function WorkspacesPanel() {
  const [scope, setScope] = useProjectExportScope();
  const [selected, setSelected] = useScopedSelection(scope);
  const [files, setFiles] = useState(true);
  const [secrets, setSecrets] = useState(false);
  const [passphrase, setPassphrase] = useState(EMPTY_PASSPHRASE);
  const [reloadKey, setReloadKey] = useState(0);
  const exporter = useSectionExport(() => setReloadKey((key) => key + 1));

  const create = () =>
    exporter.create(
      scope,
      { workspaces: selected },
      { includeDependencies: false, includeWorkspaceFiles: files, includeSecrets: secrets, skipOnError: true },
      passphrase,
    );

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <h2 className="mb-1 text-lg font-semibold">Export workspaces</h2>
        <p className="mb-4 text-xs text-muted-foreground">
          The workspace record always travels. Add its files to include the working tree (may be large).
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <CandidateList
          type="workspace"
          scope={scope}
          selection={selected}
          onChange={setSelected}
          label="Workspaces"
          emptyLabel="This project has no workspaces."
        />
        <Separator className="my-4" />
        <div className="mb-5 space-y-2.5">
          <Part label="Workspace files" sub="the working tree under the workspace (may be large)" checked={files} onChange={setFiles} />
          <SecretsOption checked={secrets} onChange={setSecrets} passphrase={passphrase} onPassphraseChange={setPassphrase} />
        </div>
        <Button onClick={() => void create()} disabled={isEmptySelection(selected, null) || exporter.creating}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {exporter.creating ? "Starting…" : "Create export"}
        </Button>
        {exporter.passwordDialog}
      </div>
      <ExportsList section="workspaces" reloadKey={reloadKey} />
    </div>
  );
}
