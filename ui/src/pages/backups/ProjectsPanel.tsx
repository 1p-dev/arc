import { useEffect, useState } from "react";
import { DatabaseBackup } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  useBackupApi,
  type EntityType,
  type Selection,
} from "@/gateway/backupApi";
import { ExportsList, Part, categoryOf, runCreateExport } from "./ExportsList";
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
  {
    type: "chat",
    key: "chats",
    label: "Chats",
    optional: true,
    sub: "conversations with their uploads; can be large",
  },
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
  const [creating, setCreating] = useState(false);
  const key = scopeKey(scope);
  const [countsState, setCountsState] = useState<{ key: string; counts: Record<string, number> | null }>({
    key,
    counts: null,
  });
  if (countsState.key !== key) setCountsState({ key, counts: null });
  const counts = countsState.key === key ? countsState.counts : null;

  useEffect(() => {
    let alive = true;
    Promise.all(BUNDLE_TYPES.map(async ({ type, key: selectionKey }) => [
      selectionKey,
      (await api.listCandidates(type, scope)).length,
    ] as const)).then((entries) => {
      if (alive) setCountsState({ key, counts: Object.fromEntries(entries) });
    });
    return () => { alive = false; };
  }, [api, key, scope]);

  const create = async () => {
    const selection: Selection = {};
    for (const item of BUNDLE_TYPES) {
      if (enabled[item.key]) selection[item.key] = "all";
    }
    if (Object.keys(selection).length === 0) return;
    setCreating(true);
    try {
      await runCreateExport(api, scope, selection, {
        includeDependencies: true,
        includeWorkspaceFiles: workspaceFiles,
        includeSecrets: secrets,
        includeAgentSkills: agentSkills,
        skipOnError: true,
      });
    } finally {
      setCreating(false);
    }
  };

  const selectedCount = Object.values(enabled).filter(Boolean).length;
  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <h2 className="text-lg font-semibold mb-1">Export a Project bundle</h2>
        <p className="text-xs text-muted-foreground mb-4">
          Compose one portable project graph from the ordinary resource exporters. Shared resources are
          packed once and retain every selected membership.
        </p>
        <ProjectScopePicker scope={scope} onChange={setScope} />
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {BUNDLE_TYPES.map((item) => (
            <Part
              key={item.key}
              label={item.label}
              sub={
                counts
                  ? `${counts[item.key] ?? 0} in scope${item.sub ? ` — ${item.sub}` : ""}`
                  : "counting…"
              }
              checked={enabled[item.key] === true}
              onChange={(checked) => setEnabled((current) => ({ ...current, [item.key]: checked }))}
            />
          ))}
        </div>
        <Separator className="my-4" />
        <div className="space-y-2.5 mb-5">
          <Part
            label="Memory Space content"
            sub="included with each selected Memory Space"
            checked
            disabled
          />
          <Part
            label="Workspace files"
            sub="working trees can be large"
            checked={workspaceFiles}
            onChange={setWorkspaceFiles}
          />
          <Part
            label="Agent-private skills"
            sub="skills stored in each agent workspace"
            checked={agentSkills}
            onChange={setAgentSkills}
          />
          <Part
            label="Secrets"
            sub="credentials and API keys in plain text"
            checked={secrets}
            onChange={setSecrets}
            danger
          />
        </div>
        <Button onClick={create} disabled={selectedCount === 0 || creating}>
          <DatabaseBackup className="w-4 h-4" />
          {creating ? "Starting…" : "Create Project bundle"}
        </Button>
      </div>
      <ExportsList filter={(record) => categoryOf(record.selection) === "projectBundle"} />
    </div>
  );
}
