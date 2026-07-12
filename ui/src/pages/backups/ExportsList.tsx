import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Copy, Download, FileArchive, RefreshCw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Card } from "@/components/ui/card";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import {
  useBackupApi,
  type Candidate,
  type EntityType,
  type ExportFlags,
  type ExportScope,
  type ExportPart,
  type ExportRecord,
  type Selection,
} from "@/gateway/backupApi";
import { toast } from "sonner";
import { downloadZip } from "client-zip";

// Shared building blocks for the per-category export panels (Agents, Shared
// skills, Flows & Jobs): the candidate picker, the exports list + row, the
// create helper, and the category classifier used to filter the list per tab.

export type ExportCategory =
  | "agents"
  | "sharedSkills"
  | "flowsJobs"
  | "workspaces"
  | "memorySpaces"
  | "projectBundle"
  | "scheduledTasks"
  | "contacts"
  | "other";

const SELECTION_LABELS: Record<keyof Selection, { singular: string; plural: string }> = {
  agents: { singular: "Agent", plural: "Agents" },
  skills: { singular: "Skill", plural: "Skills" },
  systemNotes: { singular: "System note", plural: "System notes" },
  workspaces: { singular: "Workspace", plural: "Workspaces" },
  jobs: { singular: "Job", plural: "Jobs" },
  flows: { singular: "Flow", plural: "Flows" },
  flowProviders: { singular: "Flow provider", plural: "Flow providers" },
  memorySystems: { singular: "Memory Space", plural: "Memory Spaces" },
  scheduledTasks: { singular: "Scheduled Task", plural: "Scheduled Tasks" },
  contactLists: { singular: "Contact list", plural: "Contact lists" },
  chats: { singular: "Chat", plural: "Chats" },
  projects: { singular: "Legacy project snapshot", plural: "Legacy project snapshots" },
};

/** Which tab an export belongs to, inferred from its selection. Skills and
 *  system notes both live under the Skills tab. */
export function categoryOf(s: Selection): ExportCategory {
  const projectLinkedCount = [
    s.agents,
    s.workspaces,
    s.memorySystems,
    s.flows,
    s.jobs,
    s.scheduledTasks,
    s.contactLists,
  ].filter(Boolean).length;
  if (projectLinkedCount >= 3) return "projectBundle";
  if (s.agents) return "agents";
  if (s.skills || s.systemNotes) return "sharedSkills";
  if (s.jobs || s.flows || s.flowProviders) return "flowsJobs";
  if (s.memorySystems) return "memorySpaces";
  if (s.workspaces) return "workspaces";
  if (s.scheduledTasks) return "scheduledTasks";
  if (s.contactLists) return "contacts";
  return "other";
}

function formatBytes(n: number | null): string {
  if (n == null) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTimeUntil(ms: number | null): string {
  if (ms == null) return "—";
  const remaining = ms - Date.now();
  if (remaining <= 0) return "expired";
  const h = Math.floor(remaining / (60 * 60 * 1000));
  const m = Math.floor((remaining % (60 * 60 * 1000)) / (60 * 1000));
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleString();
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Kick off an export with consistent secret-confirm + toast + error mapping. */
export async function runCreateExport(
  api: ReturnType<typeof useBackupApi>,
  scope: ExportScope,
  selection: Selection,
  flags: ExportFlags,
): Promise<boolean> {
  if (flags.includeSecrets) {
    const ok = window.confirm(
      "Including secrets will export credentials, API keys, and tokens in plain text.\n\nContinue?",
    );
    if (!ok) return false;
  }
  try {
    await api.startExport(scope, selection, flags);
    toast.success("Export started");
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    toast.error(
      /unknown method/i.test(msg)
        ? "Backup isn't available on this gateway — rebuild the Easy plugin and restart the gateway."
        : msg,
    );
    return false;
  }
}

/** A titled section wrapper for grouping pickers within a panel. */
export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <div className="text-xs font-medium uppercase tracking-wider text-muted-foreground mb-1.5">{title}</div>
      {children}
    </div>
  );
}

/** A labelled checkbox row used for the per-part export options. */
export function Part({
  label,
  sub,
  checked,
  onChange,
  disabled,
  danger,
}: {
  label: string;
  sub?: string;
  checked: boolean;
  onChange?: (v: boolean) => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <label className={`flex items-start gap-2 text-sm ${disabled ? "opacity-70" : "cursor-pointer"}`}>
      <Checkbox
        checked={checked}
        disabled={disabled}
        onCheckedChange={(v) => onChange?.(!!v)}
        className="mt-0.5"
      />
      <span>
        <span className={danger ? "text-destructive font-medium" : "font-medium"}>{label}</span>
        {sub && <span className="text-muted-foreground"> — {sub}</span>}
      </span>
    </label>
  );
}

/** Multi-select over a category's candidate items, with select-all. */
export function CandidatePicker({
  type,
  scope,
  selected,
  onChange,
  emptyLabel,
}: {
  type: EntityType;
  scope: ExportScope;
  selected: Set<string>;
  onChange: (next: Set<string>) => void;
  emptyLabel?: string;
}) {
  const api = useBackupApi();
  const scopeKey = scope.kind === "project" ? `project:${scope.projectId}` : scope.kind;
  const [loaded, setLoaded] = useState<{ key: string; items: Candidate[] | null }>({
    key: scopeKey,
    items: null,
  });
  if (loaded.key !== scopeKey) setLoaded({ key: scopeKey, items: null });
  const items = loaded.key === scopeKey ? loaded.items : null;

  useEffect(() => {
    let alive = true;
    api.listCandidates(type, scope).then((rows) => {
      if (alive) setLoaded({ key: scopeKey, items: rows });
    });
    return () => {
      alive = false;
    };
  }, [api, scope, scopeKey, type]);

  if (items === null) return <div className="text-xs text-muted-foreground">Loading…</div>;
  if (items.length === 0) {
    return <div className="text-xs text-muted-foreground">{emptyLabel ?? "Nothing available."}</div>;
  }

  const allSelected = items.every((i) => selected.has(i.id));
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  };
  const toggleAll = () => onChange(allSelected ? new Set() : new Set(items.map((i) => i.id)));

  return (
    <div className="space-y-1.5">
      <label className="flex items-center gap-2 text-sm cursor-pointer font-medium">
        <Checkbox checked={allSelected} onCheckedChange={toggleAll} />
        Select all ({items.length})
      </label>
      <div className="max-h-56 overflow-y-auto rounded-lg border border-border divide-y divide-border">
        {items.map((i) => (
          <label
            key={i.id}
            className="flex items-center gap-2 text-sm cursor-pointer px-3 py-1.5 hover:bg-sidebar-accent/40"
          >
            <Checkbox checked={selected.has(i.id)} onCheckedChange={() => toggle(i.id)} />
            <span className="truncate">{i.name}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

/** The list of finished/in-progress exports, optionally filtered to a tab. */
export function ExportsList({ filter }: { filter?: (rec: ExportRecord) => boolean }) {
  const api = useBackupApi();
  const [exports, setExports] = useState<ExportRecord[]>([]);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setExports(await api.listExports());
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 3000);
    return () => clearInterval(t);
  }, [refresh]);

  const shown = filter ? exports.filter((e) => filter(e)) : exports;

  return (
    <div>
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-lg font-semibold">Exports</h2>
        <Button variant="ghost" size="sm" onClick={refresh} disabled={loading} className="rounded-full">
          <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>
      {shown.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-card/40 px-6 py-12 flex flex-col items-center justify-center text-center">
          <div className="w-12 h-12 rounded-lg bg-sidebar-accent flex items-center justify-center mb-3">
            <FileArchive className="w-6 h-6 text-brand-icon" strokeWidth={1.75} />
          </div>
          <p className="text-sm font-medium text-foreground">No exports yet</p>
          <p className="text-xs text-muted-foreground mt-1 max-w-sm">
            Choose what to export above and hit Create export. Finished archives appear here.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {shown.map((exp) => (
            <ExportRow key={exp.id} rec={exp} onChange={refresh} />
          ))}
        </div>
      )}
    </div>
  );
}

function ExportRow({ rec, onChange }: { rec: ExportRecord; onChange: () => void }) {
  const api = useBackupApi();
  const [expanded, setExpanded] = useState(false);
  const [parts, setParts] = useState<ExportPart[] | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [ticker, setTicker] = useState(0);

  useEffect(() => {
    const t = setInterval(() => setTicker((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);
  void ticker;

  useEffect(() => {
    if (rec.status !== "ready") return;
    api.getExportStatus(rec.id).then((s) => {
      if (s) setParts(s.parts);
    });
  }, [api, rec.id, rec.status]);

  // SAME-ORIGIN relative path: served by the gateway origin in prod, proxied by
  // Vite in dev. An absolute httpBaseUrl URL is cross-origin and CORS-blocked.
  const partUrl = (token: string, filename: string): string =>
    `/__files__/${token}/${encodeURIComponent(filename)}`;

  const downloadOne = async (p: ExportPart) => {
    try {
      const res = await fetch(partUrl(p.serveToken, p.filename));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      downloadBlob(blob, p.filename);
    } catch (err) {
      toast.error(`Download failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const downloadAll = async () => {
    if (!parts || parts.length === 0) return;
    setDownloading(true);
    try {
      if (parts.length === 1) {
        await downloadOne(parts[0]);
        return;
      }
      const inputs = await Promise.all(
        parts.map(async (p) => {
          const res = await fetch(partUrl(p.serveToken, p.filename));
          if (!res.ok) throw new Error(`HTTP ${res.status} for ${p.filename}`);
          return { name: p.filename, input: res };
        }),
      );
      const blob = await downloadZip(inputs).blob();
      downloadBlob(blob, `backup-${rec.id}.zip`);
    } catch (err) {
      toast.error(`Download failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDownloading(false);
    }
  };

  const del = async () => {
    if (!window.confirm("Delete this export? The archive will be removed from the server.")) return;
    await api.deleteExport(rec.id);
    onChange();
  };

  const rerun = async () => {
    try {
      await api.rerunExport(rec.id);
      toast.success("Re-run started with a new export id");
      onChange();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const summary = entitySummary(rec.selection);
  const statusColor =
    rec.status === "ready"
      ? "text-[hsl(var(--status-done))]"
      : rec.status === "failed"
      ? "text-destructive"
      : rec.status === "expired"
      ? "text-muted-foreground"
      : "text-[hsl(var(--status-warn))]";

  // One action list for the ⋮ dropdown and the card's right-click menu.
  // The inline Download-all button stays; per-part actions stay in the
  // expanded sub-list.
  const rowActions: RowAction[] = [];
  if (rec.status === "ready") {
    rowActions.push({
      key: "download-all",
      label: downloading ? "Downloading…" : "Download all",
      icon: Download,
      disabled: !parts || downloading,
      onSelect: () => void downloadAll(),
    });
  }
  rowActions.push(
    { key: "rerun", label: "Re-run", icon: RefreshCw, onSelect: () => void rerun() },
    { key: "delete", label: "Delete", icon: Trash2, destructive: true, separatorBefore: true, onSelect: () => void del() },
  );

  return (
    <RowActionsContextMenu items={rowActions}>
    <Card className="rounded-lg border-border shadow-sm p-4">
      <div className="flex items-center gap-3">
        <button onClick={() => setExpanded((e) => !e)} className="p-1 text-muted-foreground hover:text-foreground">
          {expanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </button>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-3 text-sm">
            <span className={`font-medium ${statusColor}`}>{rec.status}</span>
            <span className="text-muted-foreground truncate">{summary}</span>
          </div>
          <div className="text-xs text-muted-foreground mt-0.5">
            {formatDate(rec.createdAt)} · {rec.partCount ?? "?"} parts · {formatBytes(rec.totalBytes)} · TTL{" "}
            {formatTimeUntil(rec.ttlExpiresAt)}
          </div>
          {rec.error && <div className="text-xs text-destructive mt-1">{rec.error}</div>}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {rec.status === "ready" && (
            <Button variant="outline" size="sm" onClick={downloadAll} disabled={!parts || downloading}>
              <Download className="w-4 h-4 mr-1" />
              {downloading ? "Downloading…" : "Download all"}
            </Button>
          )}
          <RowActionsDropdown items={rowActions} ariaLabel="Export actions" />
        </div>
      </div>
      {expanded && parts && (
        <div className="mt-3 space-y-1 pl-8">
          {parts.map((p) => (
            <div key={p.partNumber} className="flex items-center gap-3 text-xs">
              <span className="text-muted-foreground w-16">
                Part {p.partNumber}/{parts.length}
              </span>
              <span className="flex-1 truncate font-mono">{p.filename}</span>
              <span className="text-muted-foreground w-16 text-right">{formatBytes(p.bytes)}</span>
              <button
                className="text-muted-foreground hover:text-foreground"
                title={p.sha256}
                onClick={() => {
                  navigator.clipboard.writeText(p.sha256);
                  toast.success("SHA-256 copied");
                }}
              >
                <Copy className="w-3 h-3" />
              </button>
              <Button variant="ghost" size="sm" onClick={() => downloadOne(p)}>
                <Download className="w-3.5 h-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </Card>
    </RowActionsContextMenu>
  );
}

function entitySummary(selection: Selection): string {
  const parts: string[] = [];
  for (const key of Object.keys(selection) as Array<keyof Selection>) {
    const v = selection[key];
    const label = SELECTION_LABELS[key];
    if (v === "all") parts.push(`All ${label.plural}`);
    else if (Array.isArray(v) && v.length > 0) {
      parts.push(`${v.length} ${v.length === 1 ? label.singular : label.plural}`);
    }
  }
  return parts.length > 0 ? parts.join(", ") : "(empty)";
}
