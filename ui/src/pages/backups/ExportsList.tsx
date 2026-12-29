/* eslint-disable react-refresh/only-export-components */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Copy, Download, FileArchive, ListTree, Loader2, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import { formatDecimalBytes } from "@/lib/bytes";
import { ExpandingBody } from "@/components/ui/ExpandingBody";
import { cn } from "@/lib/utils";
import {
  EXPORT_FAILURE_WORDS,
  describeBackupError,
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
import type { ReauthProof } from "@/gateway/backupContracts";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { additionsSummary, entitySummary } from "./export-summary";
import { BackupCodeReveal } from "@/components/settings/vault/BackupCodeReveal";
import { clickDownload } from "./downloads";
import { ExportNotes } from "./ExportNotes";
import { SET_DOWNLOAD_ICONS, SetDownloadButton, setDownloadChoices, useSetDownload } from "./set-download";
import { PassphraseFields, passphraseProblem, EMPTY_PASSPHRASE, type PassphraseDraft } from "./PassphraseFields";
import { useReauthCheck } from "./ReauthCheck";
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
 * reveals the passphrase fields; the export then asks the operator to confirm it's them.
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
 * passphrase and the re-check. Returns true when it started.
 */
export function useSectionExport(onStarted?: () => void) {
  const api = useBackupApi();
  const [passwordDialog, askReauth] = useReauthCheck();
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
      let reauth: ReauthProof | null = null;
      if (flags.includeSecrets) {
        reauth = await askReauth({
          title: "Export with secrets",
          description: "This export carries credentials.",
          confirmLabel: "Start export",
        });
        if (!reauth) return false;
      }
      setCreating(true);
      try {
        await api.startExport({
          scope,
          selection,
          flags,
          ...(exclude ? { exclude } : {}),
          ...(flags.includeSecrets && reauth ? { passphrase: passphrase.passphrase, reauth } : {}),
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

/** "links expire in 21 h", or null when there are no links to speak of. */
function linksExpire(iso: string | null): string | null {
  if (!iso) return null;
  const remaining = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(remaining)) return null;
  if (remaining <= 0) return "links expired";
  const hours = Math.floor(remaining / (60 * 60 * 1000));
  return hours > 0 ? `links expire in ${hours} h` : `links expire in ${Math.max(1, Math.floor(remaining / 60_000))} min`;
}

/** The status chip's colours, with the status-tone tokens the site's lists use. */
const STATUS_CHIP: Record<ExportStatus, string> = {
  ready: "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--tone-success-fg))]",
  building: "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--tone-warning-fg))]",
  failed: "bg-destructive/10 text-destructive",
  expired: "bg-muted text-muted-foreground",
};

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
        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-card shadow-surface" aria-label={label}>
          {list.items.map((item) => (
            <li key={item.exportId} className="bg-card">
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
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [detail, setDetail] = useState<ExportStatusResponse | null>(null);
  const status = detail?.status ?? item.status;

  // The same ways to take the set as the Backup tab's download area: the
  // first on the row, the rest in its menu, never the same one twice.
  const download = useSetDownload(item.exportId, detail);

  // A building export is watched on its own, so the list itself never polls;
  // a ready or expanded one is read once, for the ways to take it and its part links.
  const building = status === "building";
  const needsDetail = building || expanded || status === "ready";
  const detailGenRef = useRef(0);
  const loadDetail = useCallback(() => {
    const gen = detailGenRef.current;
    void api.exportStatus(item.exportId).then(
      (next) => { if (detailGenRef.current === gen) setDetail(next); },
      () => undefined,
    );
  }, [api, item.exportId]);

  useEffect(() => {
    detailGenRef.current += 1;
    if (!needsDetail) return;
    loadDetail();
    return () => {
      detailGenRef.current += 1;
    };
  }, [loadDetail, needsDetail]);

  // Keep polling while hidden if the operator started following/saving parts
  // into a folder from this row; otherwise pause while hidden and catch up on show.
  const keepPollingHidden = needsDetail && building && download.following;
  useEffect(() => {
    if (!keepPollingHidden) return;
    const timer = window.setInterval(loadDetail, 3000);
    return () => window.clearInterval(timer);
  }, [keepPollingHidden, loadDetail]);

  useVisiblePolling(loadDetail, needsDetail && building && !download.following, 3000);

  const choices = setDownloadChoices(item.exportId, detail, download);
  const onRow = choices.find((choice) => choice.primary) ?? null;
  const inMenu = choices.filter((choice) => choice !== onRow);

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
  const alsoHolds = item.kind === "full" ? null : additionsSummary(item.added);
  const failed = status === "failed";
  const error = detail?.error ?? item.error;
  const partCount = detail && detail.parts.length > 0 ? detail.parts.length : item.partCount;
  const hasParts = !failed && (partCount ?? 0) > 0;
  const expiry = status === "ready" ? linksExpire(detail?.expiresAt ?? item.expiresAt) : null;
  // Only what exists: a failed backup has no parts or links to count.
  const meta = failed
    ? []
    : [
        ...(partCount ? [`${partCount} ${partCount === 1 ? "part" : "parts"}`] : []),
        ...(item.totalBytes != null ? [formatDecimalBytes(item.totalBytes)] : []),
        ...(item.encrypted ? ["encrypted"] : []),
        ...(building ? ["being prepared"] : []),
        ...(expiry ? [expiry] : []),
      ];

  const rowActions: RowAction[] = [
    ...inMenu.map((choice) => ({
      key: choice.key,
      label: choice.shortLabel,
      icon: SET_DOWNLOAD_ICONS[choice.key],
      onSelect: () => (choice.link ? clickDownload(choice.link) : choice.run?.()),
    })),
    ...(hasParts
      ? [{ key: "parts", label: expanded ? "Hide parts" : "Show parts", icon: ListTree, onSelect: () => setExpanded((open) => !open) }]
      : []),
    // A backup of everything starts again from Back up now, behind the
    // re-check and passphrase a re-run here cannot ask for.
    ...(item.kind !== "full" ? [{ key: "rerun", label: "Run again", icon: RefreshCw, onSelect: () => void rerun() }] : []),
    { key: "delete", label: "Delete", icon: Trash2, destructive: true, separatorBefore: true, onSelect: () => void del() },
  ];

  return (
    <RowActionsContextMenu items={rowActions}>
      <div className="px-3 py-2">
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
          {hasParts ? (
            <button
              type="button"
              onClick={() => setExpanded((open) => !open)}
              className="mt-px flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
              aria-expanded={expanded}
              aria-label={expanded ? `Hide parts of ${summary}` : `Show parts of ${summary}`}
            >
              {expanded ? <ChevronDown className="h-4 w-4" aria-hidden="true" /> : <ChevronRight className="h-4 w-4" aria-hidden="true" />}
            </button>
          ) : (
            <span className="h-5 w-5 shrink-0" aria-hidden="true" />
          )}
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className={cn("shrink-0 rounded px-1.5 py-px text-[10px] font-medium", STATUS_CHIP[status])}>{STATUS_LABEL[status]}</span>
              <span className="min-w-0 truncate text-sm font-medium text-foreground">{summary}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{formatWhen(item.createdAt)}</span>
            </div>
            {alsoHolds ? <p className="text-xs text-muted-foreground" data-row-added>{alsoHolds}</p> : null}
            {meta.length > 0 ? <p className="text-xs text-muted-foreground" data-row-meta>{meta.join(" · ")}</p> : null}
            {failed ? (
              <div className="text-xs" data-row-failure>
                <p className="text-foreground">
                  {EXPORT_FAILURE_WORDS[item.errorCode ?? "failed"]}
                  {error ? (
                    <>
                      {" "}
                      <button
                        type="button"
                        className="text-primary hover:underline"
                        aria-expanded={detailsOpen}
                        onClick={() => setDetailsOpen((open) => !open)}
                      >
                        {detailsOpen ? "Hide details" : "Details"}
                      </button>
                    </>
                  ) : null}
                </p>
                <ExpandingBody open={detailsOpen && Boolean(error)}>
                  <p className="mt-1 break-words text-muted-foreground">{error}</p>
                </ExpandingBody>
              </div>
            ) : null}
            {detail && !failed && (detail.skippedCount > 0 || detail.warningCount > 0) ? (
              <ExportNotes exportId={item.exportId} skippedCount={detail.skippedCount} warningCount={detail.warningCount} variant="line" />
            ) : null}
            {status === "ready" && detail?.backupCodes && (detail.backupCodes.unlock || detail.backupCodes.move) ? (
              <div className="mt-1.5 space-y-1.5" data-row-backup-codes>
                {detail.backupCodes.move ? (
                  <BackupCodeReveal
                    compact
                    itemId={detail.backupCodes.move.itemId}
                    label="Move backup code"
                    expired={
                      detail.backupCodes.move.expiresAt
                        ? Date.parse(detail.backupCodes.move.expiresAt) <= Date.now()
                        : false
                    }
                  />
                ) : null}
                {detail.backupCodes.unlock ? (
                  <BackupCodeReveal
                    compact
                    itemId={detail.backupCodes.unlock.itemId}
                    label="Unlock backup code"
                  />
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="flex basis-full items-center justify-start gap-1 pl-8 sm:basis-auto sm:justify-end sm:pl-0">
            {onRow ? <SetDownloadButton choice={onRow} compact /> : null}
            <RowActionsDropdown items={rowActions} ariaLabel="Export actions" contentClassName="w-56" triggerClassName="shrink-0" />
          </div>
        </div>
        <ExpandingBody open={expanded}>
          {detail === null ? (
            <div className="mt-2 pl-8 text-xs text-muted-foreground"><Loader2 className="mr-1 inline h-3 w-3 animate-spin" aria-hidden="true" />Loading parts…</div>
          ) : (
            <ul className="mt-2 space-y-1 pl-8" aria-label="Parts">
              {detail.parts.map((part) => (
                <li key={part.partNumber} className="flex items-center gap-3 text-xs">
                  <span className="w-16 shrink-0 text-muted-foreground">Part {part.partNumber}</span>
                  <span className="min-w-0 flex-1 truncate font-mono">{part.filename}</span>
                  <span className="w-16 shrink-0 text-right text-muted-foreground">{part.bytes == null ? "" : formatDecimalBytes(part.bytes)}</span>
                  {part.sha256 ? (
                    <button
                      type="button"
                      className="shrink-0 text-muted-foreground hover:text-foreground"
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
                      className="inline-flex h-8 shrink-0 items-center rounded-md px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
                      aria-label={`Download part ${part.partNumber}`}
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    </a>
                  ) : (
                    <span className="w-8 shrink-0" aria-hidden="true" />
                  )}
                </li>
              ))}
            </ul>
          )}
        </ExpandingBody>
      </div>
    </RowActionsContextMenu>
  );
}
