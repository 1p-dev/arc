import { useEffect, useState } from "react";
import { DatabaseBackup } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { useBackupApi, type EntityType, type Selection } from "@/gateway/backupApi";
import { ExportsList, Part, SecretsOption, useSectionExport } from "./ExportsList";
import { EMPTY_PASSPHRASE } from "./PassphraseFields";
import { ProjectScopePicker, scopeKey, useProjectExportScope } from "./ProjectScopePicker";

const BUNDLE_TYPES: Array<{
  type: EntityType;
  key: keyof Selection;
  label: string;
  /** Off unless the operator asks: conversations and their uploads dominate size. */
  optional?: boolean;
  sub?: string;
}> = [
  { type: "projectSkill", key: "projectSkills", label: "Project Skills" },
  { type: "agent", key: "agents", label: "Agents" },
  { type: "workspace", key: "workspaces", label: "Workspaces" },
  { type: "memorySystem", key: "memorySystems", label: "Memory Spaces" },
  { type: "flow", key: "flows", label: "Flows" },
  { type: "job", key: "jobs", label: "Jobs" },
  { type: "scheduledTask", key: "scheduledTasks", label: "Scheduled Tasks" },
  { type: "contactList", key: "contactLists", label: "Contact lists" },
  { type: "chat", key: "chats", label: "Chats", optional: true, sub: "conversations with their uploads; can be large" },
];

export default function ProjectsPanel() {
  const api = useBackupApi();
  const [scope, setScope] = useProjectExportScope();
  const [enabled, setEnabled] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(BUNDLE_TYPES.map(({ key, optional }) => [key, !optional])),
  );
  const [workspaceFiles, setWorkspaceFiles] = useState(false);
  const [agentSkills, setAgentSkills] = useState(false);
  const [secrets, setSecrets] = useState(false);
  const [passphrase, setPassphrase] = useState(EMPTY_PASSPHRASE);
  const [reloadKey, setReloadKey] = useState(0);
  const exporter = useSectionExport(() => setReloadKey((current) => current + 1));
  const key = scopeKey(scope);
  const [countsState, setCountsState] = useState<{ key: string; counts: Partial<Record<EntityType, number>> | null }>({
    key,
    counts: null,
  });
  if (countsState.key !== key) setCountsState({ key, counts: null });
  const counts = countsState.key === key ? countsState.counts : null;

  // One call for every count in scope, not nine full candidate lists.
  useEffect(() => {
    let alive = true;
    api.countCandidates({ scope }).then(
      (answer) => { if (alive) setCountsState({ key, counts: answer.counts }); },
      () => { if (alive) setCountsState({ key, counts: {} }); },
    );
    return () => { alive = false; };
  }, [api, key, scope]);

  const create = () => {
    const picks: Partial<Record<keyof Selection, "all">> = {};
    for (const item of BUNDLE_TYPES) {
      if (enabled[item.key]) picks[item.key] = "all";
    }
    return exporter.create(
      scope,
      picks,
      {
        includeDependencies: true,
        includeWorkspaceFiles: workspaceFiles,
        includeSecrets: secrets,
        includeAgentSkills: agentSkills,
        skipOnError: true,
      },
      passphrase,
    );
  };

  const selectedCount = Object.values(enabled).filter(Boolean).length;
  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <h2 className="mb-1 text-lg font-semibold">Export a Project bundle</h2>
        <p className="mb-4 text-xs text-muted-foreground">
          Compose one portable project graph from the ordinary resource exporters. Shared resources are packed once and retain every selected membership.
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {BUNDLE_TYPES.map((item) => (
            <Part
              key={item.key}
              label={item.label}
              sub={counts ? `${counts[item.type] ?? 0} in scope${item.sub ? `; ${item.sub}` : ""}` : "counting…"}
              checked={enabled[item.key] === true}
              onChange={(checked) => setEnabled((current) => ({ ...current, [item.key]: checked }))}
            />
          ))}
        </div>
        <Separator className="my-4" />
        <div className="mb-5 space-y-2.5">
          <Part label="Memory Space content" sub="included with each selected Memory Space" checked disabled />
          <Part label="Workspace files" sub="working trees can be large" checked={workspaceFiles} onChange={setWorkspaceFiles} />
          <Part label="Agent-private skills" sub="skills stored in each agent workspace" checked={agentSkills} onChange={setAgentSkills} />
          <SecretsOption checked={secrets} onChange={setSecrets} passphrase={passphrase} onPassphraseChange={setPassphrase} />
        </div>
        <Button onClick={() => void create()} disabled={selectedCount === 0 || exporter.creating}>
          <DatabaseBackup className="h-4 w-4" aria-hidden="true" />
          {exporter.creating ? "Starting…" : "Create Project bundle"}
        </Button>
        {exporter.passwordDialog}
      </div>
      <ExportsList section="projectBundle" reloadKey={reloadKey} />
    </div>
  );
}
