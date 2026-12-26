import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Copy, FileJson, Pencil, Play, RefreshCw, Save, Search } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RowActionsContextMenu, type RowAction } from "@/components/RowActionsMenu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { GatewayContext } from "@/gateway/store";
import { EntryPointInputDialog } from "./EntryPointInputDialog";
import {
  buildPredatesInputSchema,
  readEntryPointFields,
  REBUILD_FOR_INPUTS_MESSAGE,
  type EntryPointField,
} from "./entry-point-input";
import { useJobsApi } from "@/gateway/jobsApi";
import { useFlows, type FlowSummary } from "@/hooks/useFlows";
import { useFlowProviders, type FlowProvider } from "@/hooks/useFlowProviders";

type ConfigKind = "flow-binding" | "provider-config";

type ConfigRow = {
  id: string;
  kind: ConfigKind;
  name: string;
  providerId?: string;
  workspaceId: string;
  workspaceName: string;
  path: string;
  sourcePath: string;
  description: string;
};

/** The half of `flow.builds.list`'s row this table needs. The same rows
 *  `FlowLibraryTable` already reads; kept minimal here rather than shared,
 *  because widening it is how two surfaces start disagreeing about a build. */
type FlowConfigBuild = {
  entryPointInputSchema?: Record<string, unknown> | null;
  /** #590, same signal as FlowLibraryTable: one detector, not two. */
  sourceDeclaresEntryPoint?: boolean;
  status: "built" | "failed";
  /** Set when the flow was deleted: no run starts from this build any more. */
  retiredAt?: string | null;
  /** With the artifact's seal: where the build's runs read their settings. */
  artifactAvailable?: boolean;
  artifact?: { integrityHash?: string };
};

type EditorState = {
  row: ConfigRow;
  draft: string;
  original: string;
  exists: boolean;
  loading: boolean;
  saving: boolean;
  error: string | null;
  /** The save the text still stands as, from its start to the next edit: an answer about any other save is late. */
  saveId?: number;
  /** The saved setting waits for the flow's next build. */
  waitsForBuild?: boolean;
};

export interface FlowConfigsTableProps {
  onCountChange?: (count: number) => void;
}

export default function FlowConfigsTable({ onCountChange }: FlowConfigsTableProps) {
  const gw = useContext(GatewayContext);
  const navigate = useNavigate();
  const workspaceApi = useJobsApi();
  const { flows, loading: flowsLoading, error: flowsError, refresh: refreshFlows } = useFlows();
  const { providers, loading: providersLoading, error: providersError, refresh: refreshProviders } = useFlowProviders();
  const [query, setQuery] = useState("");
  const [editor, setEditor] = useState<EditorState | null>(null);
  const lastSaveId = useRef(0);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [inputPrompt, setInputPrompt] = useState<{
    row: ConfigRow;
    fields: EntryPointField[];
    schema: unknown;
    refusal: string | null;
  } | null>(null);

  const rows = useMemo(() => {
    const flowRows = flows.map(flowToConfigRow);
    const providerRows = providers
      .map(providerToConfigRow)
      .filter((row): row is ConfigRow => Boolean(row));
    return [...flowRows, ...providerRows].sort((a, b) => a.name.localeCompare(b.name));
  }, [flows, providers]);

  useEffect(() => {
    onCountChange?.(rows.length);
  }, [rows.length, onCountChange]);

  const filtered = useMemo(() => {
    if (!query.trim()) return rows;
    const q = query.trim().toLowerCase();
    return rows.filter((row) =>
      row.name.toLowerCase().includes(q) ||
      row.workspaceName.toLowerCase().includes(q) ||
      row.workspaceId.toLowerCase().includes(q) ||
      row.path.toLowerCase().includes(q) ||
      row.description.toLowerCase().includes(q),
    );
  }, [query, rows]);

  const refresh = useCallback(() => {
    void refreshFlows();
    void refreshProviders();
  }, [refreshFlows, refreshProviders]);

  const openEditor = useCallback(async (row: ConfigRow) => {
    setEditor({
      row,
      draft: "",
      original: "",
      exists: true,
      loading: true,
      saving: false,
      error: null,
    });

    try {
      const file = await workspaceApi.downloadNamedWorkspaceFile(row.workspaceId, row.path);
      const text = decodeText(file.contentBase64);
      const formatted = formatJsonText(text);
      setEditor({
        row,
        draft: formatted,
        original: formatted,
        exists: true,
        loading: false,
        saving: false,
        error: null,
      });
    } catch (err) {
      const draft = defaultConfigFor(row);
      setEditor({
        row,
        draft,
        original: "",
        exists: false,
        loading: false,
        saving: false,
        error: errorMessage(err),
      });
    }
  }, [workspaceApi]);

  /** The build a run of this flow would start from, read when it's needed: one can be accepted while the page is open. */
  const readBuildForNextRun = useCallback(async (row: ConfigRow): Promise<FlowConfigBuild | undefined> => {
    try {
      const res = await gw.request("flow.builds.list", {
        workspaceId: row.workspaceId,
        flowName: row.name,
        status: "built",
      });
      if (!res.ok) return undefined;
      return buildForNextRun((res.payload as { builds?: FlowConfigBuild[] } | undefined)?.builds ?? []);
    } catch {
      // Unknown, not an error of its own: a save stands either way, and the runtime checks a run's inputs itself.
      return undefined;
    }
  }, [gw]);

  /** Says in the open editor that a saved flow setting waits for a build, where the flow's runs read a stored copy. */
  const noteIfWaitsForBuild = useCallback(async (row: ConfigRow, saveId: number) => {
    if (row.kind !== "flow-binding") return;
    if (!runsReadStoredCopy(await readBuildForNextRun(row))) return;
    setEditor((current) => current?.saveId === saveId ? { ...current, waitsForBuild: true } : current);
  }, [readBuildForNextRun]);

  const saveEditor = useCallback(async () => {
    if (!editor) return;

    let formatted: string;
    try {
      formatted = `${JSON.stringify(JSON.parse(editor.draft), null, 2)}\n`;
    } catch (err) {
      setEditor((current) => current ? { ...current, error: errorMessage(err) ?? "Invalid JSON" } : current);
      toast.error("Invalid JSON");
      return;
    }

    const saveId = ++lastSaveId.current;
    setEditor((current) => current ? { ...current, saving: true, error: null, saveId, waitsForBuild: false } : current);
    try {
      await workspaceApi.uploadNamedWorkspaceFile(
        editor.row.workspaceId,
        editor.row.path,
        encodeText(formatted),
        true,
      );
      toast.success(editor.exists ? "Config saved" : "Config created");
      setEditor((current) => current
        ? {
            ...current,
            draft: formatted,
            original: formatted,
            exists: true,
            saving: false,
            error: null,
          }
        : current);
      void noteIfWaitsForBuild(editor.row, saveId);
    } catch (err) {
      setEditor((current) => current
        ? { ...current, saving: false, error: errorMessage(err) ?? "Failed to save config" }
        : current);
      toast.error(errorMessage(err) ?? "Failed to save config");
    }
  }, [editor, noteIfWaitsForBuild, workspaceApi]);

  const formatDraft = useCallback(() => {
    setEditor((current) => {
      if (!current) return current;
      try {
        return { ...withDraft(current, `${JSON.stringify(JSON.parse(current.draft), null, 2)}\n`), error: null };
      } catch (err) {
        return { ...current, error: errorMessage(err) ?? "Invalid JSON" };
      }
    });
  }, []);

  const copyPath = useCallback((path: string) => {
    void navigator.clipboard.writeText(path);
    toast.success("Path copied");
  }, []);

  const markBusy = useCallback((id: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const startRun = useCallback(async (
    row: ConfigRow,
    input: Record<string, unknown>,
    fromPrompt: boolean,
  ) => {
    const id = `run:${row.id}`;
    markBusy(id, true);
    try {
      const res = await gw.request("flow.runs.start", {
        workspaceId: row.workspaceId,
        flowName: row.name,
        input,
        agentId: "main",
        triggeredBy: { kind: "manual", ref: "flow-config-run" },
      });
      if (!res.ok) {
        const message = errorMessage(res.error);
        // A refusal while the dialog is open belongs IN the dialog, beside the
        // values that caused it; a toast behind a modal is a message nobody
        // reads and the operator retypes the same input.
        if (fromPrompt) {
          setInputPrompt((prev) => (prev ? { ...prev, refusal: message ?? "The run was refused." } : prev));
          return;
        }
        toast.error(message ?? "No accepted build found for this flow");
        return;
      }
      const payload = res.payload as { run?: { id?: string } } | undefined;
      const runId = payload?.run?.id;
      setInputPrompt(null);
      toast.success("Flow run started");
      if (runId) navigate(`/manage/flows/${runId}`);
    } catch (err) {
      const message = errorMessage(err) ?? "Failed to start flow run";
      if (fromPrompt) {
        setInputPrompt((prev) => (prev ? { ...prev, refusal: message } : prev));
        return;
      }
      toast.error(message);
    } finally {
      markBusy(id, false);
    }
  }, [gw, markBusy, navigate]);

  const runLatestBuild = useCallback(async (row: ConfigRow) => {
    if (row.kind !== "flow-binding") return;
    // A build with declared Entry Point inputs is asked for, not guessed at:
    // `input: {}` is what #582 refuses, and before #582 it produced a green run
    // that did nothing. A build with none keeps the one click it always had --
    // most flows have no Entry Point, and a dialog in front of those would be
    // worse than the bug this fixes. When the build can't be read, Run stays
    // that one click and the runtime decides.
    const id = `run:${row.id}`;
    markBusy(id, true);
    try {
      const build = await readBuildForNextRun(row);
      if (build && buildPredatesInputSchema(build)) {
        toast.error(REBUILD_FOR_INPUTS_MESSAGE, { duration: 12_000 });
        return;
      }
      const schema = build?.entryPointInputSchema;
      const fields = readEntryPointFields(schema);
      if (fields) {
        // A prompt another row opened meanwhile stays: it may hold typed values.
        setInputPrompt((open) => open ?? { row, fields, schema, refusal: null });
        return;
      }
      await startRun(row, {}, false);
    } finally {
      markBusy(id, false);
    }
  }, [markBusy, readBuildForNextRun, startRun]);

  const loading = flowsLoading || providersLoading;
  const error = flowsError || providersError;
  const dirty = editor ? editor.draft !== editor.original : false;
  const promptKeyCount = editor ? countPromptKeys(editor.draft) : 0;

  return (
    <>
      {inputPrompt ? (
        <EntryPointInputDialog
          open
          flowName={inputPrompt.row.name}
          fields={inputPrompt.fields}
          schema={inputPrompt.schema}
          busy={busyIds.has(`run:${inputPrompt.row.id}`)}
          refusal={inputPrompt.refusal}
          onCancel={() => setInputPrompt(null)}
          onSubmit={(input) => void startRun(inputPrompt.row, input, true)}
        />
      ) : null}
      <div className="py-3 flex items-center gap-2 flex-wrap">
        <div className="relative">
          <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            className="pl-8 w-72"
            placeholder="Search configs"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className="text-xs text-muted-foreground ml-1 whitespace-nowrap">
          {rows.length} config{rows.length === 1 ? "" : "s"}
        </div>
        <div className="flex-1" />
        <Button
          variant="outline"
          size="icon"
          onClick={refresh}
          aria-label="Refresh"
          disabled={loading}
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>

      {error && (
        <div className="mb-4 rounded-xl border border-rose-500/40 bg-rose-500/8 px-3 py-2 text-sm text-rose-700">
          {error}
        </div>
      )}

      {!loading && filtered.length === 0 && (
        <div className="overflow-hidden rounded-lg border border-border bg-card shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.12)] py-16 text-center text-sm text-muted-foreground">
          {query ? "No configs match your search." : "No flow configs found."}
        </div>
      )}

      {filtered.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-border bg-card shadow-[0_2px_12px_-4px_hsl(var(--brand-icon)/0.12)]">
          <table className="w-full table-fixed text-sm">
            <thead className="border-b bg-muted/35 text-xs text-muted-foreground">
              <tr>
                <th className="w-[40%] px-3 py-2 text-left font-medium">Config</th>
                <th className="w-[20%] px-3 py-2 text-left font-medium">Type</th>
                <th className="px-3 py-2 text-left font-medium">Workspace</th>
                <th className="w-[200px] px-3 py-2 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((row) => {
                // Right-click menu mirroring the inline Run/Edit buttons (which
                // stay) and adding the copy-path action; rows aren't clickable.
                const rowActions: RowAction[] = [];
                if (row.kind === "flow-binding") {
                  rowActions.push({
                    key: "run",
                    label: "Run",
                    icon: Play,
                    disabled: busyIds.has(`run:${row.id}`),
                    onSelect: () => void runLatestBuild(row),
                  });
                }
                rowActions.push(
                  { key: "edit", label: "Edit", icon: Pencil, onSelect: () => void openEditor(row) },
                  { key: "copy-path", label: "Copy path", icon: Copy, onSelect: () => copyPath(row.path) },
                );
                return (
                <RowActionsContextMenu key={row.id} items={rowActions}>
                <tr className="border-b last:border-0 hover:bg-muted/25">
                  <td className="px-3 py-3 align-top">
                    <div className="flex items-center gap-2 min-w-0">
                      <FileJson className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <div className="min-w-0">
                        {row.kind === "provider-config" && row.providerId ? (
                          <Link
                            to={providerHref(row.workspaceId, row.providerId)}
                            className="block truncate font-medium text-primary underline-offset-2 hover:underline"
                          >
                            {row.name}
                          </Link>
                        ) : (
                          <div className="truncate font-medium text-foreground">{row.name}</div>
                        )}
                        <div className="mt-0.5 truncate text-xs text-muted-foreground">{row.description}</div>
                      </div>
                    </div>
                  </td>
                  <td className="px-3 py-3 align-top">
                    <Badge variant="outline" className="text-[11px] px-1.5 py-0">
                      {row.kind === "flow-binding" ? "Flow bindings" : "Provider config"}
                    </Badge>
                  </td>
                  <td className="px-3 py-3 align-top">
                    <div className="min-w-0">
                      <Link
                        to={`/workspaces/${encodeURIComponent(row.workspaceId)}`}
                        className="block truncate text-primary underline-offset-2 hover:underline"
                      >
                        {row.workspaceName || row.workspaceId}
                      </Link>
                      <button
                        type="button"
                        onClick={() => copyPath(row.path)}
                        className="mt-0.5 block max-w-full truncate font-mono text-xs text-muted-foreground hover:text-foreground"
                        title={`Click to copy: ${row.path}`}
                      >
                        {row.path}
                      </button>
                    </div>
                  </td>
                  <td className="px-3 py-3 text-right align-top">
                    <div className="inline-flex items-center justify-end gap-1">
                      {row.kind === "flow-binding" && (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-7 gap-1.5"
                            disabled={busyIds.has(`run:${row.id}`)}
                            onClick={() => void runLatestBuild(row)}
                          >
                            <Play className="h-3.5 w-3.5" />
                            Run
                          </Button>
                        </>
                      )}
                      <Button variant="outline" size="sm" className="h-7" onClick={() => void openEditor(row)}>
                        Edit
                      </Button>
                    </div>
                  </td>
                </tr>
                </RowActionsContextMenu>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Dialog open={Boolean(editor)} onOpenChange={(open) => { if (!open) setEditor(null); }}>
        <DialogContent className="max-w-4xl">
          {editor && (
            <>
              <DialogHeader>
                <DialogTitle>{editor.row.name}</DialogTitle>
                <DialogDescription>
                  {editor.row.path}
                </DialogDescription>
              </DialogHeader>

              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Badge variant="outline" className="text-[11px] px-1.5 py-0">
                  {editor.exists ? "Existing" : "New"}
                </Badge>
                {promptKeyCount > 0 && (
                  <Badge variant="outline" className="text-[11px] px-1.5 py-0">
                    {promptKeyCount} prompt field{promptKeyCount === 1 ? "" : "s"}
                  </Badge>
                )}
                {dirty && <span>Unsaved changes</span>}
              </div>

              {editor.error && (
                <div className="rounded-xl border border-[hsl(var(--status-warn))]/40 bg-[hsl(var(--status-warn)/0.12)] px-3 py-2 text-sm text-[hsl(var(--status-warn))]">
                  {editor.exists ? editor.error : "Config file does not exist yet."}
                </div>
              )}

              <Textarea
                value={editor.draft}
                onChange={(event) => setEditor((current) => current ? withDraft(current, event.target.value) : current)}
                className="min-h-[440px] resize-y font-mono text-xs leading-5"
                spellCheck={false}
                disabled={editor.loading || editor.saving}
              />

              {editor.waitsForBuild && (
                <p role="status" className="text-xs text-muted-foreground">{SETTING_WAITS_FOR_BUILD}</p>
              )}

              <DialogFooter className="gap-2 sm:justify-between">
                <div className="flex items-center gap-2">
                  {/* The footer's four buttons are one size, the Button's own (ui-design: one row, one size). */}
                  <Button variant="outline" onClick={formatDraft} disabled={editor.loading || editor.saving}>
                    Format
                  </Button>
                  <Button variant="outline" onClick={() => copyPath(editor.row.path)}>
                    <Copy className="mr-1.5 h-3.5 w-3.5" />
                    Copy path
                  </Button>
                </div>
                <div className="flex items-center gap-2">
                  <Button variant="outline" onClick={() => setEditor(null)}>
                    Close
                  </Button>
                  <Button onClick={() => void saveEditor()} disabled={editor.loading || editor.saving || !dirty}>
                    <Save className="mr-1.5 h-4 w-4" />
                    Save
                  </Button>
                </div>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

/** The editor with its text changed, typed or formatted: what was said about the last save no longer stands. */
function withDraft(editor: EditorState, draft: string): EditorState {
  return draft === editor.draft ? editor : { ...editor, draft, saveId: undefined, waitsForBuild: false };
}

const SETTING_WAITS_FOR_BUILD =
  "Saved. This flow runs on the settings from its last build, so this change can't take effect until it's built again.";

/**
 * The build a run of the flow starts from, out of that flow's own list. The list comes in the order a run picks its
 * build (accepted revision, newest first), and a run passes over a deleted flow's builds.
 */
function buildForNextRun(builds: FlowConfigBuild[]): FlowConfigBuild | undefined {
  return builds.find((candidate) => candidate.status === "built" && !candidate.retiredAt);
}

/**
 * Whether the flow's runs read the settings copied into its build, not the file in the flow's folder. The runtime
 * seals a build (`integrityHash`) as it stores its copy; one with no seal reads the folder, where a saved setting
 * reaches the next run.
 */
function runsReadStoredCopy(build: FlowConfigBuild | undefined): boolean {
  return Boolean(build?.artifact?.integrityHash) && build?.artifactAvailable === true;
}

function flowToConfigRow(flow: FlowSummary): ConfigRow {
  const flowPath = toWorkspaceRelative(flow.path);
  const dir = workspaceDirOf(flowPath);
  const path = dir ? `${dir}/bindings.json` : "bindings.json";
  return {
    id: `flow:${flow.workspaceId}:${flow.name}`,
    kind: "flow-binding",
    name: flow.name,
    workspaceId: flow.workspaceId,
    workspaceName: flow.workspaceName,
    path,
    sourcePath: flowPath,
    description: flow.description || "Flow bindings",
  };
}

function providerToConfigRow(provider: FlowProvider): ConfigRow | null {
  const configuredPath = providerConfigPath(provider);
  if (!configuredPath) return null;
  const description = providerConfigDescription(provider);
  return {
    id: `provider:${provider.workspaceId}:${provider.id}`,
    kind: "provider-config",
    name: provider.name,
    providerId: provider.id,
    workspaceId: provider.workspaceId,
    workspaceName: provider.workspaceId,
    path: configuredPath,
    sourcePath: toWorkspaceRelative(provider.path),
    description,
  };
}

function providerConfigPath(provider: FlowProvider): string | null {
  for (const key of ["configPath", "configurationPath", "bindingsPath"]) {
    const value = provider.manifest[key];
    if (typeof value === "string" && value.trim()) return normaliseWorkspacePath(value);
  }
  return null;
}

function providerConfigDescription(provider: FlowProvider): string {
  const manifest = provider.manifest;
  const direct = stringField(manifest.configDescription) ||
    stringField(manifest.configurationDescription);
  if (direct) return direct;

  const config = isRecord(manifest.config) ? stringField(manifest.config.description) : "";
  if (config) return config;

  const sources = Array.isArray(manifest.sources) ? manifest.sources : [];
  const sourceDescriptions = sources
    .map((source) => isRecord(source) ? stringField(source.description) : "")
    .filter(Boolean);
  if (sourceDescriptions.length === 1) return sourceDescriptions[0];
  if (sourceDescriptions.length > 1) {
    return `Configures ${sourceDescriptions.length} provider sources: ${sourceDescriptions.slice(0, 2).join("; ")}${sourceDescriptions.length > 2 ? "; ..." : ""}`;
  }

  return provider.description?.trim() || "Provider config";
}

function defaultConfigFor(row: ConfigRow): string {
  if (row.kind === "flow-binding") {
    return `${JSON.stringify({
      version: 1,
      flow: row.name,
      bindings: [],
    }, null, 2)}\n`;
  }
  return "{\n}\n";
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function countPromptKeys(text: string): number {
  try {
    const parsed = JSON.parse(text) as unknown;
    return countPromptKeysInValue(parsed);
  } catch {
    return 0;
  }
}

function countPromptKeysInValue(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  if (Array.isArray(value)) return value.reduce((n, item) => n + countPromptKeysInValue(item), 0);
  return Object.entries(value as Record<string, unknown>).reduce(
    (n, [key, child]) => n + (key.startsWith("llm:") ? 1 : 0) + countPromptKeysInValue(child),
    0,
  );
}

function formatJsonText(text: string): string {
  try {
    return `${JSON.stringify(JSON.parse(text), null, 2)}\n`;
  } catch {
    return text;
  }
}

function toWorkspaceRelative(path: string): string {
  const normalised = path.replace(/\\/g, "/");
  const marker = "/workspaces/";
  const idx = normalised.indexOf(marker);
  if (idx >= 0) {
    const parts = normalised.slice(idx + marker.length).split("/");
    if (parts.length > 1) return parts.slice(1).join("/");
  }
  return normalised.replace(/^\/+/, "");
}

function normaliseWorkspacePath(path: string): string {
  return toWorkspaceRelative(path).replace(/^\.?\//, "");
}

function providerHref(workspaceId: string, providerId: string): string {
  const params = new URLSearchParams({ ws: workspaceId, provider: providerId });
  return `/manage/flows/providers?${params.toString()}`;
}

function workspaceDirOf(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/");
  const i = norm.lastIndexOf("/");
  return i > 0 ? norm.slice(0, i) : "";
}

function decodeText(base64: string): string {
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.slice(3));
  }
  return new TextDecoder().decode(bytes);
}

function encodeText(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function errorMessage(err: unknown): string | null {
  if (!err) return null;
  if (typeof err === "string") return err;
  if (typeof err === "object" && err && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}
