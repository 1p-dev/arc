import { useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { CandidateList } from "./CandidateList";
import { ExportsList, Part, useSectionExport } from "./ExportsList";
import { ProjectScopePicker, useProjectExportScope, useScopedSelection } from "./ProjectScopePicker";
import { isEmptySelection } from "./selection";

export default function MemorySpacesPanel() {
  const [scope, setScope] = useProjectExportScope();
  const [selected, setSelected] = useScopedSelection(scope);
  const [reloadKey, setReloadKey] = useState(0);
  const exporter = useSectionExport(() => setReloadKey((key) => key + 1));

  const create = () =>
    exporter.create(scope, { memorySystems: selected }, {
      includeDependencies: true,
      includeWorkspaceFiles: false,
      includeSecrets: false,
      skipOnError: true,
    });

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <h2 className="mb-1 text-lg font-semibold">Export Memory Spaces</h2>
        <p className="mb-4 text-xs text-muted-foreground">
          Export registered Memory Spaces with their contracts, settings, access rules and durable content. Required workspace definitions are added automatically; caches and Fold credentials do not travel.
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <CandidateList
          type="memorySystem"
          scope={scope}
          selection={selected}
          onChange={setSelected}
          label="Memory Spaces"
          emptyLabel="This project has no Memory Spaces."
        />
        <Separator className="my-4" />
        <div className="mb-5">
          <Part label="Memory Space content" sub="contracts, settings, access rules and durable memory" checked disabled />
        </div>
        <Button onClick={() => void create()} disabled={isEmptySelection(selected, null) || exporter.creating}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          {exporter.creating ? "Starting…" : "Create Memory Space export"}
        </Button>
        {exporter.passwordDialog}
      </div>
      <ExportsList section="memorySpaces" reloadKey={reloadKey} />
    </div>
  );
}
