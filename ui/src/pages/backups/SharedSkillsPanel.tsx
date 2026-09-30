import { useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { CandidateList } from "./CandidateList";
import { ExportsList, Section, SecretsOption, useSectionExport } from "./ExportsList";
import { EMPTY_PASSPHRASE } from "./PassphraseFields";
import { NOTHING_SELECTED, isEmptySelection, type PickerSelection } from "./selection";

const GLOBAL_SCOPE = { kind: "global" } as const;

export default function SharedSkillsPanel() {
  const [skills, setSkills] = useState<PickerSelection>(NOTHING_SELECTED);
  const [notes, setNotes] = useState<PickerSelection>(NOTHING_SELECTED);
  const [secrets, setSecrets] = useState(false);
  const [passphrase, setPassphrase] = useState(EMPTY_PASSPHRASE);
  const [reloadKey, setReloadKey] = useState(0);
  const exporter = useSectionExport(() => setReloadKey((key) => key + 1));

  const nothing = isEmptySelection(skills, null) && isEmptySelection(notes, null);
  const create = () =>
    exporter.create(
      GLOBAL_SCOPE,
      { skills, systemNotes: notes },
      { includeDependencies: false, includeWorkspaceFiles: false, includeSecrets: secrets, skipOnError: true },
      passphrase,
    );

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <h2 className="mb-1 text-lg font-semibold">Export skills</h2>
        <p className="mb-4 text-xs text-muted-foreground">
          Your shared custom skills (one library, shared across all agents) and your system notes, the refinements you've saved onto the built-in system skills. The built-in skills themselves are never exported.
        </p>
        <div className="space-y-4">
          <Section title="Shared skills">
            <CandidateList type="skill" scope={GLOBAL_SCOPE} selection={skills} onChange={setSkills} label="Shared skills" emptyLabel="No shared custom skills yet." />
          </Section>
          <Section title="System notes">
            <CandidateList
              type="systemNote"
              scope={GLOBAL_SCOPE}
              selection={notes}
              onChange={setNotes}
              label="System notes"
              emptyLabel="No refinements saved onto system skills yet."
            />
          </Section>
        </div>
        <Separator className="my-4" />
        <SecretsOption checked={secrets} onChange={setSecrets} passphrase={passphrase} onPassphraseChange={setPassphrase} />
        <Button className="mt-5" onClick={() => void create()} disabled={nothing || exporter.creating}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {exporter.creating ? "Starting…" : "Create export"}
        </Button>
        {exporter.passwordDialog}
      </div>
      <ExportsList section="sharedSkills" reloadKey={reloadKey} />
    </div>
  );
}
