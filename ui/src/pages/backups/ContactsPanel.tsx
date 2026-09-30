import { useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { CandidateList } from "./CandidateList";
import { ExportsList, SecretsOption, useSectionExport } from "./ExportsList";
import { EMPTY_PASSPHRASE } from "./PassphraseFields";
import { ProjectScopePicker, useProjectExportScope, useScopedSelection } from "./ProjectScopePicker";
import { isEmptySelection } from "./selection";

export default function ContactsPanel() {
  const [scope, setScope] = useProjectExportScope();
  const [selected, setSelected] = useScopedSelection(scope);
  const [secrets, setSecrets] = useState(false);
  const [passphrase, setPassphrase] = useState(EMPTY_PASSPHRASE);
  const [reloadKey, setReloadKey] = useState(0);
  const exporter = useSectionExport(() => setReloadKey((key) => key + 1));

  const create = () =>
    exporter.create(
      scope,
      { contactLists: selected },
      { includeDependencies: false, includeWorkspaceFiles: false, includeSecrets: secrets, skipOnError: true },
      passphrase,
    );

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <h2 className="mb-1 text-lg font-semibold">Export contact lists</h2>
        <p className="mb-4 text-xs text-muted-foreground">
          Each list travels with all of its contacts and channel addresses. Provider authentication and account credentials stay with the installation that owns them.
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <CandidateList
          type="contactList"
          scope={scope}
          selection={selected}
          onChange={setSelected}
          label="Contact lists"
          emptyLabel="This project has no contact lists."
        />
        <Separator className="my-4" />
        <SecretsOption
          checked={secrets}
          onChange={setSecrets}
          passphrase={passphrase}
          onPassphraseChange={setPassphrase}
          sub="secret-labelled metadata; ordinary contact addresses always travel"
        />
        <Button className="mt-5" onClick={() => void create()} disabled={isEmptySelection(selected, null) || exporter.creating}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {exporter.creating ? "Starting…" : "Create export"}
        </Button>
        {exporter.passwordDialog}
      </div>
      <ExportsList section="contacts" reloadKey={reloadKey} />
    </div>
  );
}
