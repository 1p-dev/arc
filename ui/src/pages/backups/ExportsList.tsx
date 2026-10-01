/* eslint-disable react-refresh/only-export-components */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Copy, Download, FileArchive, Loader2, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import { formatDecimalBytes } from "@/lib/bytes";
import {
  describeBackupError,
  formatPreparedSetManifestFileName,
  selectionToWire,
  useBackupApi,
  type ExportFlags,
  type ExportListItem,
  type ExportListKind,
  type ExportScope,
  type ExportSection,
  type ExportStatus,
  type ExportStatusResponse,
  type Selection,
} from "@/gateway/backupApi";
import { entitySummary } from "./export-summary";
import { downloadInTurn } from "./downloads";
import { ExportNotes } from "./ExportNotes";
import { PassphraseFields, passphraseProblem, EMPTY_PASSPHRASE, type PassphraseDraft } from "./PassphraseFields";
import { usePasswordCheck } from "./PasswordCheck";
import { toSelectionMode, type PickerSelection } from "./selection";
import { usePagedList } from "./usePagedList";

// Shared building blocks for the "..." sections (Agents, Skills, Flows and
// Jobs, ...): the option rows, the secrets option, the export helper and the
// section's own paged list of exports.

const EXPORTS_PAGE_SIZE = 20;

/** A titled group of pickers within a section. */
export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 text-xs font-medium uppercase tracking-wider text-muted-foreground">{title}</div>
      {children}
    </div>
  );
}

/** A labelled checkbox row for an export option. */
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
      <Checkbox checked={checked} disabled={disabled} onCheckedChange={(v) => onChange?.(!!v)} className="mt-0.5" />
      <span>
        <span className={danger ? "font-medium text-destructive" : "font-medium"}>{label}</span>
        {sub && <span className="text-muted-foreground">: {sub}</span>}
      </span>
    </label>
  );
}

/**
 * The "Secrets" option of a section. Ticked, the export is encrypted, so it
 * reveals the passphrase fields; the export then asks for the password again.
 */
export function SecretsOption({
  checked,
  onChange,
  passphrase,
  onPassphraseChange,
  sub = "credentials and API keys, encrypted with a passphrase you choose",
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  passphrase: PassphraseDraft;
  onPassphraseChange: (next: PassphraseDraft) => void;
  sub?: string;
}) {
  return (
    <div className="space-y-3">
      <Part label="Secrets" sub={sub} checked={checked} onChange={onChange} danger />
      {checked ? (
        <div className="pl-6">
          <PassphraseFields value={passphrase} onChange={onPassphraseChange} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * Starts a selective export from a section: selections go on the wire as
 * `"all"` plus exclusions or as the picked ids, a secrets export carries its
 * passphrase and the password check. Returns true when it started.
 */
export function useSectionExport(onStarted?: () => void) {
  const api = useBackupApi();
  const [passwordDialog, askReauth] = usePasswordCheck();
  const [creating, setCreating] = useState(false);

  const create = useCallback(
    async (
      scope: ExportScope,
      picks: Partial<Record<keyof Selection, PickerSelection | "all">>,
      flags: ExportFlags,
      passphrase: PassphraseDraft = EMPTY_PASSPHRASE,
    ): Promise<boolean> => {
      if (flags.includeSecrets) {
        const problem = passphraseProblem(passphrase);
        if (problem) {
          toast.error(problem);
          return false;
        }
      }
      const modes = Object.fromEntries(
        Object.entries(picks).map(([key, pick]) => [
          key,
          pick === "all" ? { mode: "all" as const, except: [] } : toSelectionMode(pick as PickerSelection),
        ]),
      );
      const { selection, exclude } = selectionToWire(modes);
      if (Object.keys(selection).length === 0) {
        toast.error("Choose at least one item to export.");
        return false;
      }
      let password: string | null = null;
      if (flags.includeSecrets) {
        password = await askReauth({
          title: "Export with secrets",
          description: "This export carries credentials. Enter your password to continue.",
          confirmLabel: "Start export",
        });
        if (!password) return false;
      }
      setCreating(true);
      try {
        await api.startExport({
          scope,
          selection,
          flags,
          ...(exclude ? { exclude } : {}),
          ...(flags.includeSecrets ? { passphrase: passphrase.passphrase, reauth: { password: password ?? "" } } : {}),
        });
        toast.success("Export started");
        onStarted?.();
        return true;
      } catch (err) {
        toast.error(describeBackupError(err));
        return false;
      } finally {
        setCreating(false);
      }
    },
    [api, askReauth, onStarted],
  );

  return { create, creating, passwordDialog };
}

function formatWhen(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function formatTimeUntil(iso: string | null): string {
  if (!iso) return "—";
  const remaining = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(remaining)) return "—";
  if (remaining <= 0) return "expired";
  const h = Math.floor(remaining / (60 * 60 * 1000));
  const m = Math.floor((remaining % (60 * 60 * 1000)) / (60 * 1000));
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

const STATUS_LABEL: Record<ExportStatus, string> = {
  building: "Preparing",
  ready: "Ready",
  failed: "Failed",
  expired: "Expired",
};

/**
 * Exports, newest first, paged from the server with the filter applied there:
 * one section's (the "..." sections) or one kind's (the Backup tab's Past
 * backups, `kind: "full"`).
 */
export function ExportsList({
  section,
  kind,
  reloadKey = 0,
  label = "Exports",
  showHeading = true,
  emptyText,
}: {
  section?: ExportSection;
  kind?: ExportListKind;
  reloadKey?: number;
  /** The list's heading and accessible name. */
  label?: string;
  /** False when the caller draws the heading itself. */
  showHeading?: boolean;
  /** A compact list: a loading line, and this one line when empty, in place of the large empty state. */
  emptyText?: string;
}) {
  const api = useBackupApi();
  const list = usePagedList<ExportListItem>({
    key: `${section ?? ""}|${kind ?? ""}|${reloadKey}`,
    fetchPage: (cursor) =>
      api.listExports({ ...(section ? { section } : {}), ...(kind ? { kind } : {}), cursor, limit: EXPORTS_PAGE_SIZE }),
    itemKey: (item) => item.exportId,
  });
  const sentinelRef = useRef<HTMLDivElement>(null);
  useInfiniteSentinel(sentinelRef, null, list.loadMore, list.hasMore && !list.loadingMore);

  return (
    <div>
      {showHeading ? (
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-semibold">{label}</h2>
          <Button
            variant="ghost"
            size="sm"
            onClick={list.reload}
            disabled={list.loading}
            className="rounded-full"
            aria-label={`Refresh ${label.toLowerCase()}`}
          >
            <RefreshCw className={`h-4 w-4 ${list.loading ? "animate-spin" : ""}`} aria-hidden="true" />
          </Button>
        </div>
      ) : null}
      {list.error ? (
        <div role="alert" className="text-sm text-destructive">{list.error}</div>
      ) : list.loading && list.items.length === 0 && emptyText ? (
        <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          Loading…
        </p>
      ) : !list.loading && list.items.length === 0 && emptyText ? (
        <p className="text-sm text-muted-foreground">{emptyText}</p>
      ) : !list.loading && list.items.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-border bg-card/40 px-6 py-12 text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-lg bg-sidebar-accent">
            <FileArchive className="h-6 w-6 text-brand-icon" strokeWidth={1.75} aria-hidden="true" />
          </div>
          <p className="text-sm font-medium text-foreground">No exports yet</p>
          <p className="mt-1 max-w-sm text-xs text-muted-foreground">
            Choose what to export above and press Create export. Finished archives appear here.
          </p>
        </div>
      ) : (
        <ul className="space-y-2" aria-label={label}>
          {list.items.map((item) => (
            <li key={item.exportId}>
              <ExportRow item={item} onChange={list.reload} />
            </li>
          ))}
        </ul>
      )}
      {list.hasMore ? (
        <div ref={sentinelRef} className="py-3 text-center text-xs text-muted-foreground">
          {list.loadingMore ? "Loading more…" : null}
        </div>
      ) : null}
    </div>
  );
}

function ExportRow({ item, onChange }: { item: ExportListItem; onChange: () => void }) {
  const api = useBackupApi();
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<ExportStatusResponse | null>(null);
  const status = detail?.status ?? item.status;

  // A building export is watched on its own, so the list itself never polls;
  // an expanded one is read once for its part links.
  const building = status === "building";
  const needsDetail = building || expanded;
  useEffect(() => {
    if (!needsDetail) return;
    let alive = true;
    const tick = () => {
      api.exportStatus(item.exportId).then(
        (next) => { if (alive) setDetail(next); },
        () => undefined,
      );
    };
    tick();
    const timer = building ? window.setInterval(tick, 3000) : undefined;
    return () => {
      alive = false;
      if (timer) window.clearInterval(timer);
    };
  }, [api, building, item.exportId, needsDetail]);

  // Every ready part through the browser's download manager, then the
  // manifest; the links are read fresh so none has expired in the meantime.
  const downloadAll = async () => {
    try {
      const current = await api.exportStatus(item.exportId);
      setDetail(current);
      const links = current.parts
        .filter((part) => part.downloadUrl)
        .map((part) => ({ url: part.downloadUrl as string, filename: part.filename }));
      if (current.manifestUrl) {
        links.push({ url: current.manifestUrl, filename: formatPreparedSetManifestFileName(item.exportId, item.encrypted) });
      }
      if (links.length === 0) {
        toast.error("This export has no parts left to download.");
        return;
      }
      downloadInTurn(links);
    } catch (err) {
      toast.error(describeBackupError(err));
    }
  };

  const del = async () => {
    if (!window.confirm("Delete this export? Its parts are removed from the server and its download links stop working.")) return;
    try {
      await api.deleteExport(item.exportId);
      onChange();
    } catch (err) {
      toast.error(describeBackupError(err));
    }
  };

  const rerun = async () => {
    try {
      await api.rerunExport(item.exportId);
      toast.success("Started again as a new export");
      onChange();
    } catch (err) {
      toast.error(describeBackupError(err));
    }
  };

  const summary = item.kind === "full" ? "Full backup" : entitySummary(item.selection);
  const statusColor =
    status === "ready"
      ? "text-[hsl(var(--status-done))]"
      : status === "failed"
        ? "text-destructive"
        : status === "expired"
          ? "text-muted-foreground"
          : "text-[hsl(var(--status-warn))]";

  const rowActions: RowAction[] = [];
  if (status === "ready") {
    rowActions.push({
      key: "download-all",
      label: "Download all parts",
      icon: Download,
      onSelect: () => void downloadAll(),
    });
  }
  // A backup of everything starts again from Back up now, behind the
  // password and passphrase a re-run here cannot ask for.
  if (item.kind !== "full") {
    rowActions.push({ key: "rerun", label: "Run again", icon: RefreshCw, onSelect: () => void rerun() });
  }
  rowActions.push({ key: "delete", label: "Delete", icon: Trash2, destructive: true, separatorBefore: true, onSelect: () => void del() });

  return (
    <RowActionsContextMenu items={rowActions}>
      <div className="space-y-2">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setExpanded((open) => !open)}
            className="p-1 text-muted-foreground hover:text-foreground"
            aria-expanded={expanded}
            aria-label={expanded ? `Hide parts of ${summary}` : `Show parts of ${summary}`}
          >
            {expanded ? <ChevronDown className="h-4 w-4" aria-hidden="true" /> : <ChevronRight className="h-4 w-4" aria-hidden="true" />}
          </button>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-3 text-sm">
              <span className={`font-medium ${statusColor}`}>{STATUS_LABEL[status]}</span>
              <span className="truncate text-muted-foreground">{summary}</span>
            </div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              {formatWhen(item.createdAt)} · {item.partCount ?? "?"} parts · {item.totalBytes == null ? "—" : formatDecimalBytes(item.totalBytes)} · links for {formatTimeUntil(detail?.expiresAt ?? item.expiresAt)}
              {item.encrypted ? " · encrypted" : ""}
            </div>
            {(detail?.error ?? item.error) && <div className="mt-1 text-xs text-destructive">{detail?.error ?? item.error}</div>}
            {detail && (detail.skippedCount > 0 || detail.warningCount > 0) ? (
              <div className="mt-2">
                <ExportNotes exportId={item.exportId} skippedCount={detail.skippedCount} warningCount={detail.warningCount} />
              </div>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {status === "ready" && (
              <Button variant="outline" size="sm" onClick={() => void downloadAll()}>
                <Download className="mr-1 h-4 w-4" aria-hidden="true" />
                Download all
              </Button>
            )}
            <RowActionsDropdown items={rowActions} ariaLabel="Export actions" />
          </div>
        </div>
        {expanded && (
          detail === null ? (
            <div className="pl-8 text-xs text-muted-foreground"><Loader2 className="mr-1 inline h-3 w-3 animate-spin" aria-hidden="true" />Loading parts…</div>
          ) : (
            <ul className="space-y-1 pl-8" aria-label="Parts">
              {detail.parts.map((part) => (
                <li key={part.partNumber} className="flex items-center gap-3 text-xs">
                  <span className="w-16 text-muted-foreground">Part {part.partNumber}</span>
                  <span className="flex-1 truncate font-mono">{part.filename}</span>
                  <span className="w-16 text-right text-muted-foreground">{part.bytes == null ? "—" : formatDecimalBytes(part.bytes)}</span>
                  {part.sha256 ? (
                    <button
                      type="button"
                      className="text-muted-foreground hover:text-foreground"
                      title={part.sha256}
                      aria-label={`Copy the SHA-256 of part ${part.partNumber}`}
                      onClick={() => {
                        void navigator.clipboard.writeText(part.sha256 ?? "");
                        toast.success("SHA-256 copied");
                      }}
                    >
                      <Copy className="h-3 w-3" aria-hidden="true" />
                    </button>
                  ) : null}
                  {part.downloadUrl ? (
                    <a
                      href={part.downloadUrl}
                      download={part.filename}
                      className="inline-flex h-8 items-center rounded-md px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
                      aria-label={`Download part ${part.partNumber}`}
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    </a>
                  ) : (
                    <span className="w-8 text-center text-muted-foreground">—</span>
                  )}
                </li>
              ))}
            </ul>
          )
        )}
      </div>
    </RowActionsContextMenu>
  );
}
