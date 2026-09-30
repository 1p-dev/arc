import { useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { CandidateList } from "./CandidateList";
import { ExportsList, SecretsOption, useSectionExport } from "./ExportsList";
import { EMPTY_PASSPHRASE } from "./PassphraseFields";
import { ProjectScopePicker, useProjectExportScope, useScopedSelection } from "./ProjectScopePicker";
import { isEmptySelection } from "./selection";

export default function ChatsPanel() {
  const [scope, setScope] = useProjectExportScope();
  const [selected, setSelected] = useScopedSelection(scope);
  const [secrets, setSecrets] = useState(false);
  const [passphrase, setPassphrase] = useState(EMPTY_PASSPHRASE);
  const [reloadKey, setReloadKey] = useState(0);
  const exporter = useSectionExport(() => setReloadKey((key) => key + 1));

  const create = () =>
    exporter.create(
      scope,
      { chats: selected },
      { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: secrets, skipOnError: true },
      passphrase,
    );

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <h2 className="mb-1 text-lg font-semibold">Export chats</h2>
        <p className="mb-4 text-xs text-muted-foreground">
          A chat travels with its whole conversation, the files uploaded into it, and the agent and subagent runs it is linked to. Where it was sent from does not: a chat that came in over a channel arrives on the other side as a web chat, because provider accounts stay with the installation that owns them.
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <CandidateList type="chat" scope={scope} selection={selected} onChange={setSelected} label="Chats" emptyLabel="This project has no chats." />
        <Separator className="my-4" />
        <SecretsOption
          checked={secrets}
          onChange={setSecrets}
          passphrase={passphrase}
          onPassphraseChange={setPassphrase}
          sub="without this, anything token-shaped in the conversation is masked"
        />
        <Button className="mt-5" onClick={() => void create()} disabled={isEmptySelection(selected, null) || exporter.creating}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {exporter.creating ? "Starting…" : "Create export"}
        </Button>
        {exporter.passwordDialog}
      </div>
      <ExportsList section="chats" reloadKey={reloadKey} />
    </div>
  );
}
