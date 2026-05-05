import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Copy, FileJson, Hammer, Play, RefreshCw, Save, Search } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { useJobsApi } from "@/gateway/jobsApi";
import type { GatewayClient } from "@/gateway/client";
import { useFlows, type FlowSummary } from "@/hooks/useFlows";
import { useFlowProviders, type FlowProvider } from "@/hooks/useFlowProviders";

type ConfigKind = "flow-binding" | "provider-config";

type ConfigRow = {
  id: string;
  kind: ConfigKind;
  name: string;
  workspaceId: string;
  workspaceName: string;
  path: string;
  sourcePath: string;
  description: string;
};

type EditorState = {
  row: ConfigRow;
  draft: string;
  original: string;
  exists: boolean;
  loading: boolean;
  saving: boolean;
  error: string | null;
};

type CompileProgress = {
  compileId?: string;
  state: "running" | "ready" | "accepted" | "failed";
  message: string;
  errors?: string[];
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
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [compileProgress, setCompileProgress] = useState<Map<string, CompileProgress>>(new Map());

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

    setEditor((current) => current ? { ...current, saving: true, error: null } : current);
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
    } catch (err) {
      setEditor((current) => current
        ? { ...current, saving: false, error: errorMessage(err) ?? "Failed to save config" }
        : current);
      toast.error(errorMessage(err) ?? "Failed to save config");
    }
  }, [editor, workspaceApi]);

  const formatDraft = useCallback(() => {
    setEditor((current) => {
      if (!current) return current;
      try {
        return { ...current, draft: `${JSON.stringify(JSON.parse(current.draft), null, 2)}\n`, error: null };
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

  const updateCompileProgress = useCallback((key: string, progress: CompileProgress | null) => {
    setCompileProgress((prev) => {
      const next = new Map(prev);
      if (progress) next.set(key, progress);
      else next.delete(key);
      return next;
    });
  }, []);

  const runLatestBuild = useCallback(async (row: ConfigRow) => {
    if (row.kind !== "flow-binding") return;
    const id = `run:${row.id}`;
    markBusy(id, true);
    try {
      const res = await gw.request("flow.runs.start", {
        workspaceId: row.workspaceId,
        flowName: row.name,
        input: {},
        agentId: "main",
        triggeredBy: { kind: "manual", ref: "flow-config-run" },
      });
      if (!res.ok) {
        toast.error(errorMessage(res.error) ?? "No accepted build found for this flow");
        return;
      }
      const payload = res.payload as { run?: { id?: string } } | undefined;
      const runId = payload?.run?.id;
      toast.success("Flow run started");
      if (runId) navigate(`/manage/flows/${runId}`);
    } catch (err) {
      toast.error(errorMessage(err) ?? "Failed to start flow run");
    } finally {
      markBusy(id, false);
    }
  }, [gw, markBusy, navigate]);

  const recompileAndRun = useCallback(async (row: ConfigRow) => {
    if (row.kind !== "flow-binding") return;
    const id = `compile:${row.id}`;
    markBusy(id, true);
    try {
      toast.info("Starting a fresh compile and run");
      updateCompileProgress(row.id, {
        state: "running",
        message: "Starting compiler session",
      });
      const file = await workspaceApi.downloadNamedWorkspaceFile(row.workspaceId, row.sourcePath);
      const sourceText = decodeText(file.contentBase64);
      const started = await gw.request("flow.compile.start", {
        workspaceId: row.workspaceId,
        flowName: row.name,
        flowPath: row.sourcePath,
        sourceText,
        agentId: "flowdown-compiler",
        wait: false,
      });
      if (!started.ok) {
        throw new Error(errorMessage(started.error) ?? "Failed to start compiler");
      }
      const compile = (started.payload as { compile?: { id?: string } } | undefined)?.compile;
      if (!compile?.id) throw new Error("Compiler did not return a compile id");
      updateCompileProgress(row.id, {
        compileId: compile.id,
        state: "running",
        message: "Compiler session running",
      });

      await pollCompileUntilReady(gw, compile.id, (progress) => updateCompileProgress(row.id, progress));

      const accepted = await gw.request("flow.compile.accept", {
        compileId: compile.id,
        wait: false,
        startRun: true,
        input: {},
        agentId: "main",
      });
      if (!accepted.ok) {
        throw new Error(errorMessage(accepted.error) ?? "Compiled build was not accepted");
      }
      updateCompileProgress(row.id, {
        compileId: compile.id,
        state: "accepted",
        message: "Build accepted and run started",
      });
      const payload = accepted.payload as { run?: { id?: string } } | undefined;
      const runId = payload?.run?.id;
      toast.success("Fresh build accepted and run started");
      if (runId) navigate(`/manage/flows/${runId}`);
    } catch (err) {
      const message = errorMessage(err) ?? "Failed to recompile and run flow";
      updateCompileProgress(row.id, {
        state: "failed",
        message,
      });
      toast.error(message);
    } finally {
      markBusy(id, false);
    }
  }, [gw, markBusy, navigate, updateCompileProgress, workspaceApi]);

  const loading = flowsLoading || providersLoading;
  const error = flowsError || providersError;
  const dirty = editor ? editor.draft !== editor.original : false;
  const promptKeyCount = editor ? countPromptKeys(editor.draft) : 0;

  return (
    <>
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
        <div className="mb-4 rounded-md border border-rose-500/40 bg-rose-500/8 px-3 py-2 text-sm text-rose-700">
          {error}
        </div>
      )}

      {!loading && filtered.length === 0 && (
        <div className="rounded-md border bg-card py-16 text-center text-sm text-muted-foreground">
          {query ? "No configs match your search." : "No flow configs found."}
        </div>
      )}

      {filtered.length > 0 && (
        <div className="overflow-hidden rounded-md border bg-card">
          <table className="w-full table-fixed text-sm">
            <thead className="border-b bg-muted/35 text-xs text-muted-foreground">
              <tr>
                <th className="w-[34%] px-3 py-2 text-left font-medium">Config</th>
                <th className="w-[18%] px-3 py-2 text-left font-medium">Type</th>
                <th className="w-[20%] px-3 py-2 text-left font-medium">Workspace</th>
                <th className="px-3 py-2 text-left font-medium">Path</th>
                <th className="w-[230px] px-3 py-2 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((row) => (
                <tr key={row.id} className="border-b last:border-0 hover:bg-muted/25">
                  <td className="px-3 py-3 align-top">
                    <div className="flex items-center gap-2 min-w-0">
                      <FileJson className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <div className="min-w-0">
                        <div className="truncate font-medium text-foreground">{row.name}</div>
                        <div className="mt-0.5 truncate text-xs text-muted-foreground">{row.description}</div>
                        {compileProgress.has(row.id) && (
                          <div className="mt-1 truncate text-[11px] text-muted-foreground">
                            {compileProgress.get(row.id)?.message}
                          </div>
                        )}
                      </div>
                    </div>
                  </td>
                  <td className="px-3 py-3 align-top">
                    <Badge variant="outline" className="text-[11px] px-1.5 py-0">
                      {row.kind === "flow-binding" ? "Flow bindings" : "Provider config"}
                    </Badge>
                  </td>
                  <td className="px-3 py-3 align-top">
                    <Link
                      to={`/workspaces/${encodeURIComponent(row.workspaceId)}`}
                      className="truncate text-primary underline-offset-2 hover:underline"
                    >
                      {row.workspaceName || row.workspaceId}
                    </Link>
                  </td>
                  <td className="px-3 py-3 align-top">
                    <button
                      type="button"
                      onClick={() => copyPath(row.path)}
                      className="block max-w-full truncate font-mono text-xs text-muted-foreground hover:text-foreground"
                      title={row.path}
                    >
                      {row.path}
                    </button>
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
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-7 gap-1.5"
                            disabled={busyIds.has(`compile:${row.id}`)}
                            onClick={() => void recompileAndRun(row)}
                          >
                            <Hammer className="h-3.5 w-3.5" />
                            Recompile
                          </Button>
                        </>
                      )}
                      <Button variant="outline" size="sm" className="h-7" onClick={() => void openEditor(row)}>
                        Edit
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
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
                <div className="rounded-md border border-amber-500/40 bg-amber-500/8 px-3 py-2 text-sm text-amber-800">
                  {editor.exists ? editor.error : "Config file does not exist yet."}
                </div>
              )}

              <Textarea
                value={editor.draft}
                onChange={(event) => setEditor((current) => current ? { ...current, draft: event.target.value } : current)}
                className="min-h-[440px] resize-y font-mono text-xs leading-5"
                spellCheck={false}
                disabled={editor.loading || editor.saving}
              />

              <DialogFooter className="gap-2 sm:justify-between">
                <div className="flex items-center gap-2">
                  <Button variant="outline" size="sm" onClick={formatDraft} disabled={editor.loading || editor.saving}>
                    Format
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => copyPath(editor.row.path)}>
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

async function pollCompileUntilReady(
  gw: GatewayClient,
  compileId: string,
  onProgress?: (progress: CompileProgress) => void,
) {
  const deadline = Date.now() + 10 * 60 * 1000;
  let lastErrors: string[] = [];

  while (Date.now() < deadline) {
    const res = await gw.request("flow.compile.status", { compileId, wait: false });
    if (!res.ok) {
      throw new Error(errorMessage(res.error) ?? "Failed to check compile status");
    }
    const payload = res.payload as {
      compile?: { status?: string; error?: string };
      validation?: { ok?: boolean; errors?: string[]; manifest?: unknown };
    } | undefined;
    const validation = payload?.validation;
    if (validation?.ok) {
      onProgress?.({
        compileId,
        state: "ready",
        message: "Compiler output is ready to accept",
      });
      return payload;
    }

    lastErrors = validation?.errors ?? [];
    onProgress?.({
      compileId,
      state: "running",
      message: payload?.compile?.status === "failed"
        ? (payload.compile.error || "Compiler failed")
        : "Waiting for compiler output",
      errors: lastErrors.filter((message) => !/manifest not found/i.test(message)),
    });
    const manifestExists = Boolean(validation?.manifest);
    const waitingForManifest = lastErrors.some((message) => /manifest not found/i.test(message));
    if (manifestExists && !waitingForManifest) {
      throw new Error(lastErrors.join("; ") || "Compiler output was not acceptable");
    }
    await sleep(3000);
  }

  throw new Error(lastErrors.join("; ") || "Compiler did not finish in time");
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  return {
    id: `provider:${provider.workspaceId}:${provider.id}`,
    kind: "provider-config",
    name: provider.name,
    workspaceId: provider.workspaceId,
    workspaceName: provider.workspaceId,
    path: configuredPath,
    sourcePath: toWorkspaceRelative(provider.path),
    description: provider.description ?? "Provider config",
  };
}

function providerConfigPath(provider: FlowProvider): string | null {
  for (const key of ["configPath", "configurationPath", "bindingsPath"]) {
    const value = provider.manifest[key];
    if (typeof value === "string" && value.trim()) return normaliseWorkspacePath(value);
  }
  return null;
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
