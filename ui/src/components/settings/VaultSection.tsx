import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  FileKey2,
  KeyRound,
  Loader2,
  LockKeyhole,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  RotateCw,
  Search,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  AccessRequestsPanel,
  CapabilityAccessPanel,
  GrantHistoryPanel,
  PendingBadge,
  useAccessRequests,
  useTabNavigate,
} from "@/components/settings/VaultAccessPanels";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useProject } from "@/contexts/ProjectContext";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import {
  VAULT_ITEM_KINDS,
  createVaultApi,
  type VaultApi,
  type VaultAuditRecord,
  type VaultItem,
  type VaultItemKind,
  type VaultItemMetadata,
  type VaultItemReference,
  type VaultMigrationStatus,
  type VaultRuntimeStatus,
} from "@/gateway/vaultApi";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinitions, type AssistSurface } from "@/site-assist/SiteAssistContext";

const VAULT_ASSIST_DEFS = [
  defineAssist({
    id: "manage-vault-items",
    title: "Vault: Items",
    coverage: {
      level: "partial",
      notes:
        "The assistant can find safe metadata and work with vault references. Secret entry, value replacement, deletion and legacy migration confirmation stay in the UI.",
    },
    summary:
      "Items is the searchable inventory of encrypted credentials and secure notes. It shows safe metadata, " +
      "access, rotation and status, never stored values. Add secure item creates a native encrypted item, while " +
      "the migration panel inventories older credentials and moves them only after review.",
    skills: ["ui-vault"],
    panel: {
      autoOpen: true,
      title: "Vault items",
      placeholder: "Ask about credentials or secure notes…",
    },
    prompts: [
      {
        id: "vault-find-item",
        label: "Find a secure item",
        prompt: "Help me find the right secure item without revealing its stored value.",
      },
      {
        id: "vault-migration",
        label: "Check older credentials",
        prompt: "Check whether older credentials need moving into the Easy vault, and explain the safe next step.",
      },
    ],
  }),
  defineAssist({
    id: "manage-vault-requests",
    title: "Vault: Requests",
    coverage: {
      level: "partial",
      notes:
        "The assistant can explain a request; approving or denying an operator-owned sharing decision is done here.",
    },
    summary:
      "Requests holds secure-item sharing changes waiting for an operator, including cross-project shares, blocks " +
      "and changes to operator-controlled items. Review the exact item, authenticated requester, recipient, scope " +
      "and rights before approval. Unknown or inconsistent identities cannot be approved. Capabilities below the " +
      "sharing rows are what an agent may do rather than what it may read, such as Process inspection; nobody " +
      "holds one by default and each is granted, seen and revoked per agent and project here.",
    skills: ["ui-vault"],
    prompts: [
      {
        id: "vault-review-request",
        label: "Explain a sharing request",
        mode: "draft",
        prompt: "Explain this vault sharing request and the effect of approving or denying it: ",
      },
    ],
  }),
  defineAssist({
    id: "manage-vault-activity",
    title: "Vault: Activity",
    coverage: { level: "info" },
    summary:
      "Activity shows append-only sharing history with exact principals, scopes, rights and active or revoked state, " +
      "plus the redacted use audit. Secret values are never recorded.",
    skills: ["ui-vault"],
    prompts: [
      {
        id: "vault-explain-activity",
        label: "Explain vault activity",
        prompt: "Explain how to read the sharing history and redacted audit information on this page.",
      },
    ],
  }),
] as const;

const KIND_LABELS: Record<VaultItemKind, string> = {
  "api-key": "API key",
  password: "Password",
  "private-key": "Private key",
  certificate: "Certificate",
  "oauth-bundle": "OAuth bundle",
  "credential-bundle": "Credential bundle",
  "secure-note": "Secure note",
  "secret-text": "Secret text",
};

const VAULT_PAGE_SIZE = 50;

function useDebouncedValue(value: string, delayMs = 250): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [delayMs, value]);
  return debounced;
}

function splitList(value: string): string[] {
  return [...new Set(value.split(",").map((entry) => entry.trim()).filter(Boolean))];
}

function formatDate(value?: number): string {
  if (!value) return "Never";
  return new Date(value).toLocaleString();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function migrationSummary(migration: VaultMigrationStatus | null) {
  const totals = { ready: 0, review: 0, conflicts: 0, imported: 0, failed: 0 };
  if (!migration) return totals;
  for (const section of Object.values(migration)) {
    if (!section || typeof section !== "object") continue;
    const summary = (section as { summary?: unknown }).summary;
    if (!summary || typeof summary !== "object") continue;
    for (const [key, raw] of Object.entries(summary)) {
      if (typeof raw !== "number") continue;
      const normalized = key.toLowerCase();
      if (normalized === "ready") totals.ready += raw;
      else if (normalized.includes("review")) totals.review += raw;
      else if (normalized.includes("conflict")) totals.conflicts += raw;
      else if (normalized.includes("import") || normalized === "removed") totals.imported += raw;
      else if (normalized.includes("fail")) totals.failed += raw;
    }
  }
  return totals;
}

function metadataForForm(input: {
  kind: VaultItemKind;
  title: string;
  description: string;
  tags: string;
  aliases: string;
  existing?: VaultItemMetadata;
}): VaultItemMetadata {
  return {
    kind: input.kind,
    title: input.title.trim(),
    description: input.description.trim() || undefined,
    tags: splitList(input.tags),
    aliases: splitList(input.aliases),
    exposure: input.existing?.exposure,
    provenance: input.existing?.provenance,
  };
}

type ItemEditorMode = "create" | "edit" | "rotate";

function ItemEditorDialog({
  api,
  mode,
  item,
  open,
  onOpenChange,
  onSaved,
}: {
  api: VaultApi;
  mode: ItemEditorMode;
  item?: VaultItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
}) {
  const [kind, setKind] = useState<VaultItemKind>(item?.metadata.kind ?? "api-key");
  const [title, setTitle] = useState(item?.metadata.title ?? "");
  const [description, setDescription] = useState(item?.metadata.description ?? "");
  const [tags, setTags] = useState(item?.metadata.tags.join(", ") ?? "");
  const [aliases, setAliases] = useState(item?.metadata.aliases.join(", ") ?? "");
  const [material, setMaterial] = useState("");
  const [showMaterial, setShowMaterial] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setKind(item?.metadata.kind ?? "api-key");
    setTitle(item?.metadata.title ?? "");
    setDescription(item?.metadata.description ?? "");
    setTags(item?.metadata.tags.join(", ") ?? "");
    setAliases(item?.metadata.aliases.join(", ") ?? "");
    setMaterial("");
    setShowMaterial(false);
  }, [item, open]);

  const requiresMaterial = mode !== "edit";
  const actionLabel = mode === "create" ? "Add item" : mode === "rotate" ? "Save new value" : "Save changes";

  async function submit() {
    const metadata = metadataForForm({
      kind,
      title,
      description,
      tags,
      aliases,
      existing: item?.metadata,
    });
    if (!metadata.title || (requiresMaterial && !material)) return;
    setSaving(true);
    try {
      if (mode === "create") await api.create(metadata, material);
      else if (mode === "rotate" && item) await api.replace(item.ref, metadata, material);
      else if (item) await api.update(item.ref, metadata);
      setMaterial("");
      onOpenChange(false);
      await onSaved();
      toast.success(mode === "create" ? "Secure item added" : mode === "rotate" ? "Stored value replaced" : "Details updated");
    } catch (error) {
      toast.error(`Couldn't save the item: ${errorMessage(error)}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {mode === "create" ? "Add secure item" : mode === "rotate" ? "Replace the stored value" : "Edit details"}
          </DialogTitle>
          <DialogDescription>
            {mode === "edit"
              ? "Change the name, description, tags or aliases. The stored value is never loaded into this page."
              : "The value is sent over your authenticated connection, encrypted at rest and never shown again."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="space-y-1.5 text-sm">
              <span className="font-medium">Type</span>
              <Select value={kind} onValueChange={(value) => setKind(value as VaultItemKind)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {VAULT_ITEM_KINDS.map((value) => (
                    <SelectItem key={value} value={value}>{KIND_LABELS[value]}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="space-y-1.5 text-sm">
              <span className="font-medium">Name</span>
              <Input value={title} onChange={(event) => setTitle(event.target.value)} autoComplete="off" placeholder="OpenAI production key" />
            </label>
          </div>

          <label className="block space-y-1.5 text-sm">
            <span className="font-medium">Description</span>
            <Textarea value={description} onChange={(event) => setDescription(event.target.value)} placeholder="What this unlocks and when agents should use it" />
          </label>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="space-y-1.5 text-sm">
              <span className="font-medium">Tags</span>
              <Input value={tags} onChange={(event) => setTags(event.target.value)} autoComplete="off" placeholder="openai, production, billing" />
              <span className="block text-xs text-muted-foreground">Comma-separated.</span>
            </label>
            <label className="space-y-1.5 text-sm">
              <span className="font-medium">Aliases</span>
              <Input value={aliases} onChange={(event) => setAliases(event.target.value)} autoComplete="off" placeholder="OPENAI_API_KEY, primary GPT key" />
              <span className="block text-xs text-muted-foreground">Other names agents might look for.</span>
            </label>
          </div>

          {requiresMaterial && (
            <label className="block space-y-1.5 text-sm">
              <span className="flex items-center justify-between gap-2 font-medium">
                <span>Value</span>
                <button type="button" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground" onClick={() => setShowMaterial((value) => !value)}>
                  {showMaterial ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  {showMaterial ? "Hide" : "Show"}
                </button>
              </span>
              <Textarea
                value={material}
                onChange={(event) => setMaterial(event.target.value)}
                autoComplete="new-password"
                spellCheck={false}
                className="min-h-28 font-mono"
                style={{ WebkitTextSecurity: showMaterial ? "none" : "disc" } as CSSProperties}
                placeholder="Paste the key, private key, bundle or secure note"
              />
              <span className="block text-xs text-muted-foreground">This page does not keep or show the value after saving.</span>
            </label>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="button" onClick={() => void submit()} disabled={saving || !title.trim() || (requiresMaterial && !material)}>
            {saving && <Loader2 className="animate-spin" />}
            {actionLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ItemRow({
  item,
  projectName,
  api,
  onChanged,
  onEdit,
  onRotate,
  onDetails,
  onDelete,
  onSearch,
}: {
  item: VaultItem;
  projectName: string;
  api: VaultApi;
  onChanged: () => Promise<void>;
  onEdit: () => void;
  onRotate: () => void;
  onDetails: () => void;
  onDelete: () => void;
  onSearch: (value: string) => void;
}) {
  const [busy, setBusy] = useState(false);

  async function setEnabled(enabled: boolean) {
    setBusy(true);
    try {
      await api.setEnabled(item.ref, enabled);
      await onChanged();
      toast.success(enabled ? "Item enabled" : "Item disabled");
    } catch (error) {
      toast.error(`Couldn't update the item: ${errorMessage(error)}`);
    } finally {
      setBusy(false);
    }
  }

  const conflict = item.metadata.provenance?.conflictGroupId;
  const meta = `${KIND_LABELS[item.metadata.kind]} · ${projectName} · v${item.currentVersion} · updated ${formatDate(item.updatedAt)}`;
  const provenance = item.metadata.provenance;
  const provenanceText = provenance
    ? ` · from ${provenance.sourceName ?? provenance.sourceType}${provenance.provider ? ` ${provenance.provider}` : ""}${provenance.accountHint ? ` ${provenance.accountHint}` : ""}`
    : "";
  const chips = [
    ...item.metadata.tags.map((value) => ({ key: `tag:${value}`, value, alias: false })),
    ...item.metadata.aliases.map((value) => ({ key: `alias:${value}`, value, alias: true })),
  ];
  const actions: RowAction[] = [
    { key: "edit", label: "Edit details", icon: Pencil, onSelect: onEdit, disabled: busy },
    { key: "rotate", label: "Replace value", icon: RotateCw, onSelect: onRotate, disabled: busy },
    { key: "details", label: "Details & access", icon: Users, onSelect: onDetails, disabled: busy },
    {
      key: "toggle",
      label: item.status === "active" ? "Disable" : "Enable",
      icon: Power,
      onSelect: () => void setEnabled(item.status !== "active"),
      disabled: busy,
      separatorBefore: true,
    },
    { key: "delete", label: "Delete", icon: Trash2, onSelect: onDelete, disabled: busy, destructive: true },
  ];

  return (
    <RowActionsContextMenu items={actions}>
      <div
        role="listitem"
        className="flex min-h-14 cursor-pointer items-center gap-3 rounded-md py-2.5 transition-colors hover:bg-accent/40 [content-visibility:auto] [contain-intrinsic-size:0_72px]"
        onClick={(event) => {
          const target = event.target as HTMLElement;
          if (target.closest("button, a")) return;
          onDetails();
        }}
      >
        {item.metadata.exposure === "legacy-exposed" ? (
          <FileKey2
            className="h-4 w-4 shrink-0 self-start mt-0.5 text-muted-foreground"
            aria-hidden="true"
          />
        ) : (
          <KeyRound
            className="h-4 w-4 shrink-0 self-start mt-0.5 text-yellow-500 dark:text-yellow-400"
            aria-label="Stored natively in the vault"
            role="img"
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate text-sm font-medium text-foreground">{item.metadata.title}</span>
            {item.status !== "active" && <Badge variant="idle">{item.status}</Badge>}
            {item.metadata.exposure === "legacy-exposed" && (
              <Badge variant="warn"><AlertTriangle /> Legacy (agent-readable)</Badge>
            )}
            {conflict && <Badge variant="warn"><AlertTriangle /> Possible duplicate</Badge>}
          </div>
          <div className="mt-0.5 truncate text-xs text-muted-foreground" title={meta + provenanceText}>
            {meta}{provenanceText}
          </div>
          {item.metadata.description && (
            <p className="mt-0.5 truncate text-xs text-muted-foreground" title={item.metadata.description}>
              {item.metadata.description}
            </p>
          )}
          {chips.length > 0 && (
            <div className="mt-1 flex flex-wrap gap-1">
              {chips.slice(0, 4).map((chip) => (
                <button
                  key={chip.key}
                  type="button"
                  title={`Search for ${chip.value}`}
                  onClick={() => onSearch(chip.value)}
                  className="rounded-full transition-shadow hover:ring-1 hover:ring-brand-icon/50"
                >
                  <Badge variant={chip.alias ? "outline" : "secondary"}>{chip.value}</Badge>
                </button>
              ))}
              {chips.length > 4 && <Badge variant="outline">+{chips.length - 4}</Badge>}
            </div>
          )}
        </div>
        <div className="flex w-8 shrink-0 items-center justify-center">
          {busy ? (
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label="Updating item" />
          ) : (
            <RowActionsDropdown
              items={actions}
              arrow
              ariaLabel={`Actions for ${item.metadata.title}`}
              triggerClassName="p-2.5 sm:p-1"
            />
          )}
        </div>
      </div>
    </RowActionsContextMenu>
  );
}

function MigrationPanel({
  migration,
  busy,
  onRefresh,
  onImport,
}: {
  migration: VaultMigrationStatus | null;
  busy: boolean;
  onRefresh: () => Promise<void>;
  onImport: () => Promise<void>;
}) {
  const summary = migrationSummary(migration);
  const profile = migration?.installation?.profile;
  const needsAttention = summary.ready + summary.review + summary.conflicts + summary.failed;

  if (profile === "vault-native") {
    return null;
  }

  return (
    <section className="border-t border-border/50 pt-4" aria-label="Older credentials">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="text-sm font-semibold">Older credentials</h2>
        <span className="text-xs text-muted-foreground">
          {needsAttention > 0 ? `${needsAttention} to review` : "Nothing waiting to import"}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-9 px-2.5 text-xs sm:h-8"
            onClick={() => void onRefresh()}
            disabled={busy}
          >
            <RefreshCw className={busy ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} /> Check again
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-9 px-2.5 text-xs sm:h-8"
            onClick={() => void onImport()}
            disabled={busy || summary.ready === 0}
          >
            Import
          </Button>
        </div>
      </div>
      {needsAttention > 0 && (
        <div className="mt-2 flex flex-wrap items-baseline gap-x-5 gap-y-1">
          {[
            ["Ready", summary.ready],
            ["Review", summary.review],
            ["Duplicates", summary.conflicts],
            ["Imported", summary.imported],
            ["Failed", summary.failed],
          ].map(([label, value]) => (
            <span key={label} className="text-xs text-muted-foreground">
              <span className="text-sm font-semibold tabular-nums text-foreground">{value}</span> {label}
            </span>
          ))}
        </div>
      )}
      {(summary.review > 0 || summary.conflicts > 0) && (
        <p className="mt-2 flex gap-2 text-xs text-amber-700 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>Similar credentials are kept separate. Check where each one comes from and test it before importing — don't overwrite one or put it back into an environment variable.</span>
        </p>
      )}
    </section>
  );
}

function AuditPanel({ records }: { records: VaultAuditRecord[] }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? records : records.slice(0, 8);
  return (
    <section className="border-t border-border/50 pt-4" aria-label="Recent activity">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-baseline gap-2">
          <h2 className="text-sm font-semibold">Recent activity</h2>
          <span className="truncate text-xs text-muted-foreground">Who used or changed items. Secret values are never recorded.</span>
        </div>
        {records.length > 8 && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-9 shrink-0 px-2.5 text-xs sm:h-8"
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? "Show less" : `Show all ${records.length}`}
          </Button>
        )}
      </div>
      {visible.length === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">No activity yet.</p>
      ) : (
        <div className="mt-1 divide-y divide-border/40">
          {visible.map((record) => (
            <div key={record.id} className="grid gap-x-3 gap-y-1 py-2.5 text-xs sm:grid-cols-[150px_minmax(0,1fr)_auto] sm:items-start">
              <span className="text-muted-foreground">{formatDate(record.timestamp)}</span>
              <div className="min-w-0 break-words text-muted-foreground">
                <span className="font-medium text-foreground">{record.action}</span>
                <span> · </span>
                <code className="break-all font-mono" translate="no">
                  {record.principalType}:{record.principalId}
                </code>
                <span> · via {record.consumer}</span>
                {record.detailCode ? <span> · {record.detailCode}</span> : null}
                {record.itemId ? (
                  <span>
                    {" · "}
                    <Link
                      to={`/admin/vault/${encodeURIComponent(record.itemId)}`}
                      className="text-brand-icon underline-offset-2 hover:underline"
                    >
                      Open item
                    </Link>
                    {" · "}
                    <code className="break-all font-mono" translate="no">vault:{record.itemId}</code>
                  </span>
                ) : null}
              </div>
              <Badge variant={record.outcome === "allowed" ? "done" : record.outcome === "denied" ? "warn" : "destructive"}>{record.outcome}</Badge>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function VaultSection({
  assistSurface = "tab",
  tab,
  onPendingCount,
}: {
  assistSurface?: AssistSurface;
  tab: "items" | "requests" | "activity";
  /** Reports the pending-request count so the page can badge its Requests tab. */
  onPendingCount?: (count: number) => void;
}) {
  useAssistDefinitions(VAULT_ASSIST_DEFS, `manage-vault-${tab}`, assistSurface);
  const gateway = useGateway();
  const navigate = useNavigate();
  const { projects, selectedProjectId } = useProject();
  const { status: connectionStatus } = useGatewayStatus();
  const api = useMemo(
    () => createVaultApi(gateway, { projectId: selectedProjectId }),
    [gateway, selectedProjectId],
  );
  const projectNames = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );
  const queryClient = useQueryClient();
  const [runtimeStatus, setRuntimeStatus] = useState<VaultRuntimeStatus | null>(null);
  const [migration, setMigration] = useState<VaultMigrationStatus | null>(null);
  const [audit, setAudit] = useState<VaultAuditRecord[]>([]);
  const [searchParams] = useSearchParams();
  const [query, setQuery] = useState(() => searchParams.get("query") ?? "");
  const [kindFilter, setKindFilter] = useState<"all" | VaultItemKind>("all");
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ mode: ItemEditorMode; item?: VaultItem } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<VaultItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [allProjects, setAllProjects] = useState(true);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const debouncedQuery = useDebouncedValue(query.trim());
  const highlightRequestId = searchParams.get("request");
  const setTab = useTabNavigate("/admin/vault", "items");

  const access = useAccessRequests({ allProjects, highlightId: highlightRequestId });
  // The page draws the tab strip, so it needs this count for the Requests badge.
  const pendingCount = access.requests.length;
  useEffect(() => {
    onPendingCount?.(pendingCount);
  }, [onPendingCount, pendingCount]);

  const deleteReferencesQuery = useQuery({
    queryKey: ["vault", "references", selectedProjectId, deleteTarget?.ref.id],
    queryFn: () => {
      if (!deleteTarget) throw new Error("No secure item selected");
      return api.references(deleteTarget.ref);
    },
    enabled: deleteTarget !== null,
    retry: false,
  });

  const itemsQuery = useInfiniteQuery({
    queryKey: ["vault", "items", selectedProjectId, debouncedQuery, kindFilter],
    initialPageParam: "",
    queryFn: ({ pageParam }) =>
      api.items({
        limit: VAULT_PAGE_SIZE,
        ...(debouncedQuery ? { query: debouncedQuery } : {}),
        ...(kindFilter !== "all" ? { kind: kindFilter } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: connectionStatus === "connected" && runtimeStatus?.state === "unlocked",
    staleTime: 5_000,
    retry: 1,
  });

  const items = useMemo(() => {
    const byId = new Map<string, VaultItem>();
    for (const page of itemsQuery.data?.pages ?? []) {
      for (const item of page.items) byId.set(item.ref.id, item);
    }
    return [...byId.values()];
  }, [itemsQuery.data]);
  const totalItems = itemsQuery.data?.pages[0]?.total ?? 0;
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = itemsQuery;
  const loadNextPage = useCallback(() => {
    if (!hasNextPage || isFetchingNextPage) return;
    void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);
  useInfiniteSentinel(
    sentinelRef,
    null,
    loadNextPage,
    Boolean(hasNextPage) && !isFetchingNextPage,
  );

  const load = useCallback(async () => {
    if (connectionStatus !== "connected") return;
    setLoading(true);
    setLoadError(null);
    try {
      const nextStatus = await api.status();
      setRuntimeStatus(nextStatus);
      if (nextStatus.state === "locked") {
        setMigration(null);
        setAudit([]);
        return;
      }
      const [nextMigration, nextAudit] = await Promise.all([api.migrationStatus(), api.audit()]);
      setMigration(nextMigration);
      setAudit(nextAudit);
    } catch (error) {
      setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [api, connectionStatus]);

  useEffect(() => {
    void load();
  }, [load]);

  const refreshItemsAndOverview = useCallback(async () => {
    await Promise.all([
      load(),
      queryClient.resetQueries({ queryKey: ["vault", "items"] }),
    ]);
  }, [load, queryClient]);

  async function deleteItem(force = false) {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.delete(deleteTarget.ref, { force });
      setDeleteTarget(null);
      await refreshItemsAndOverview();
      toast.success(force ? "Item force deleted" : "Item deleted");
    } catch (error) {
      toast.error(`Couldn't delete the item: ${errorMessage(error)}`);
      if (!force) void deleteReferencesQuery.refetch();
    } finally {
      setDeleting(false);
    }
  }

  async function runMigration(action: "refresh" | "import") {
    if (action === "import" && !window.confirm("Import the credentials we found into the encrypted vault? The originals stay where they are.")) return;
    setWorking(true);
    try {
      const result =
        action === "refresh" ? await api.migrationStatus() : await api.migrationImport();
      setMigration(result);
      await refreshItemsAndOverview();
      toast.success(action === "refresh" ? "Check complete" : "Credentials imported");
    } catch (error) {
      toast.error(`${action === "refresh" ? "Couldn't check for older credentials" : "Couldn't import credentials"}: ${errorMessage(error)}`);
    } finally {
      setWorking(false);
    }
  }

  async function reloadKeys() {
    setWorking(true);
    try {
      setRuntimeStatus(await api.reloadKeys());
      await refreshItemsAndOverview();
      toast.success("Key reloaded");
    } catch (error) {
      toast.error(`Couldn't unlock the vault: ${errorMessage(error)}`);
    } finally {
      setWorking(false);
    }
  }

  if (loading && !runtimeStatus) {
    return (
      <div className="flex min-h-48 items-center justify-center text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin" aria-label="Loading vault" />
      </div>
    );
  }

  if (runtimeStatus?.state === "locked") {
    return (
      <div className="rounded-lg border border-destructive/40 px-4 py-3">
        <div className="flex items-start gap-3">
          <LockKeyhole className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
          <div className="min-w-0">
            <p className="text-sm font-semibold">Vault locked</p>
            <p className="mt-1 text-xs text-muted-foreground">{runtimeStatus.itemCount} items are stored here, but the vault can't be unlocked because its encryption key isn't available ({runtimeStatus.reason.replaceAll("_", " ")}).</p>
            <p className="mt-1 text-xs text-muted-foreground">The key is kept separately from the vault (a mounted file or external KMS). Restore it, then try again — don't re-enter credentials, and never store the key next to the vault itself.</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="mt-3 h-9 px-3 text-xs sm:h-8"
              onClick={() => void reloadKeys()}
              disabled={working}
            >
              <RefreshCw className={working ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} /> Try again
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="space-y-5"
      data-assist-surface={`Vault > ${{ items: "Items", requests: "Requests", activity: "Activity" }[tab]}`}
    >
      {runtimeStatus?.state === "unlocked" && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <Badge variant="done"><CheckCircle2 /> Unlocked</Badge>
          <span>{runtimeStatus.itemCount} item{runtimeStatus.itemCount === 1 ? "" : "s"}</span>
          <span aria-hidden="true">·</span>
          <span>protected by {runtimeStatus.protection.replaceAll("_", " ")}</span>
          <span aria-hidden="true">·</span>
          <span>key <span className="font-mono">{runtimeStatus.activeKeyId}</span></span>
        </div>
      )}
      {loadError && <p className="text-xs text-destructive">{loadError}</p>}

      <Tabs value={tab}>

        <TabsContent value="items" className="space-y-5">
          {access.requests.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>{access.requests.length} sharing request{access.requests.length === 1 ? "" : "s"} waiting for a decision.</span>
              <button
                type="button"
                className="font-medium underline underline-offset-2"
                onClick={() => setTab("requests")}
              >
                Review
              </button>
            </div>
          )}

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative min-w-0 sm:w-72">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <Input
                type="search"
                className="h-11 pl-8 pr-9 text-xs sm:h-8"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                aria-label="Search vault items"
                autoComplete="off"
                placeholder="Search names, tags, aliases"
              />
              {query ? (
                <button
                  type="button"
                  className="absolute right-1 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center text-muted-foreground hover:text-foreground sm:h-6 sm:w-6"
                  aria-label="Clear vault search"
                  onClick={() => setQuery("")}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>
            <Select value={kindFilter} onValueChange={(value) => setKindFilter(value as "all" | VaultItemKind)}>
              <SelectTrigger className="h-11 text-xs sm:h-8 sm:w-44" aria-label="Filter by type"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All types</SelectItem>
                {VAULT_ITEM_KINDS.map((kind) => <SelectItem key={kind} value={kind}>{KIND_LABELS[kind]}</SelectItem>)}
              </SelectContent>
            </Select>
            <div className="flex items-center gap-1 sm:ml-auto">
              <span className="mr-1 text-xs text-muted-foreground" aria-live="polite">
                {totalItems} matching item{totalItems === 1 ? "" : "s"}
                {items.length > 0 && totalItems > items.length ? ` · ${items.length} loaded` : ""}
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-11 px-2.5 text-xs sm:h-8"
                onClick={() => void refreshItemsAndOverview()}
                disabled={loading || itemsQuery.isFetching}
              >
                <RefreshCw className={loading || itemsQuery.isFetching ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} /> Refresh
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-11 px-3 text-xs sm:h-8"
                onClick={() => setEditor({ mode: "create" })}
              >
                <Plus /> Add secure item
              </Button>
            </div>
          </div>

          <section aria-label="Secure items">
            {itemsQuery.error ? (
              <div className="flex min-h-48 flex-col items-center justify-center gap-3 text-center">
                <p className="text-sm text-destructive">{errorMessage(itemsQuery.error)}</p>
                <Button size="sm" variant="outline" className="h-11 px-3 text-xs sm:h-8" onClick={() => void itemsQuery.refetch()}>
                  Try again
                </Button>
              </div>
            ) : itemsQuery.isPending ? (
              <div className="flex min-h-48 items-center justify-center text-muted-foreground" role="status">
                <Loader2 className="h-5 w-5 animate-spin" aria-label="Loading secure items" />
              </div>
            ) : items.length === 0 ? (
              <div className="flex min-h-48 flex-col items-center justify-center px-4 text-center">
                <LockKeyhole className="mb-3 h-6 w-6 text-muted-foreground/70" />
                <p className="text-sm font-medium text-foreground">
                  {runtimeStatus?.itemCount === 0 ? "No secure items yet" : "No matching items"}
                </p>
                <p className="mt-1 max-w-md text-xs text-muted-foreground">
                  {runtimeStatus?.itemCount === 0 ? "Add an item or import an existing credential." : "Try another name, alias, tag or type."}
                </p>
                {runtimeStatus?.itemCount !== 0 && (query || kindFilter !== "all") ? (
                  <Button
                    size="sm"
                    variant="outline"
                    className="mt-4 h-11 px-3 text-xs sm:h-8"
                    onClick={() => { setQuery(""); setKindFilter("all"); }}
                  >
                    Clear filters
                  </Button>
                ) : null}
              </div>
            ) : (
              <div className="divide-y divide-border/40" role="list" aria-label="Vault secure items">
                {items.map((item) => (
                  <ItemRow
                    key={item.ref.id}
                    item={item}
                    projectName={item.projectId ? projectNames.get(item.projectId) ?? item.projectId : "Unassigned"}
                    api={api}
                    onChanged={refreshItemsAndOverview}
                    onEdit={() => setEditor({ mode: "edit", item })}
                    onRotate={() => setEditor({ mode: "rotate", item })}
                    onDetails={() => navigate(`/admin/vault/${encodeURIComponent(item.ref.id)}`)}
                    onDelete={() => setDeleteTarget(item)}
                    onSearch={setQuery}
                  />
                ))}
                <div ref={sentinelRef} className="h-px" aria-hidden="true" />
                {itemsQuery.isFetchingNextPage ? (
                  <div className="flex min-h-11 items-center justify-center gap-2 text-xs text-muted-foreground" role="status">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading more…
                  </div>
                ) : null}
              </div>
            )}
          </section>

          <MigrationPanel migration={migration} busy={working} onRefresh={() => runMigration("refresh")} onImport={() => runMigration("import")} />
        </TabsContent>

        <TabsContent value="requests" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">Sharing changes waiting for an operator's decision.</p>
            <label
              htmlFor="vault-requests-all-projects"
              className="flex min-h-8 cursor-pointer items-center gap-2 text-xs text-muted-foreground"
            >
              <Checkbox
                id="vault-requests-all-projects"
                checked={allProjects}
                onCheckedChange={(checked) => setAllProjects(checked === true)}
              />
              All projects
            </label>
          </div>
          <AccessRequestsPanel
            requests={access.requests}
            isPending={access.isPending}
            busyId={access.busyId}
            onDecide={(requestId, decision) => access.decide(requestId, decision)}
            showItemLink
            highlightId={highlightRequestId}
          />
          <CapabilityAccessPanel />
        </TabsContent>

        <TabsContent value="activity" className="space-y-5">
          <GrantHistoryPanel limit={200} />
          <AuditPanel records={audit} />
        </TabsContent>
      </Tabs>

      <ItemEditorDialog
        api={api}
        mode={editor?.mode ?? "create"}
        item={editor?.item}
        open={editor !== null}
        onOpenChange={(open) => { if (!open) setEditor(null); }}
        onSaved={refreshItemsAndOverview}
      />
      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => { if (!open && !deleting) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleteTarget?.metadata.title}?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently deletes every saved version of this item and removes all access to it. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <VaultDeleteReferences
            references={deleteReferencesQuery.data}
            loading={deleteReferencesQuery.isPending}
            failed={deleteReferencesQuery.isError}
          />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={deleting || deleteReferencesQuery.isPending}
              onClick={(event) => {
                event.preventDefault();
                void deleteItem(
                  deleteReferencesQuery.isError ||
                    (deleteReferencesQuery.data?.length ?? 0) > 0,
                );
              }}
            >
              {deleting ? <Loader2 className="animate-spin" /> : <Trash2 />}
              {deleteReferencesQuery.isError || (deleteReferencesQuery.data?.length ?? 0) > 0
                ? "Force delete item"
                : "Delete item"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function VaultDeleteReferences({
  references,
  loading,
  failed,
}: {
  references?: VaultItemReference[];
  loading: boolean;
  failed: boolean;
}) {
  if (loading) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/20 px-3 py-3 text-sm text-muted-foreground" role="status">
        <Loader2 className="h-4 w-4 animate-spin" /> Checking what still uses this item…
      </div>
    );
  }
  if (failed) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-3 text-sm text-destructive">
        <div className="flex gap-2">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <p>We couldn't check everything that uses this item, so normal deletion is blocked. Force deleting may break integrations or leave stale settings behind.</p>
        </div>
      </div>
    );
  }
  if (!references?.length) {
    return (
      <div className="rounded-lg border border-border bg-muted/20 px-3 py-3 text-sm text-muted-foreground">
        Nothing is using this item.
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-3">
      <div className="flex gap-2 text-sm text-destructive">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        <p>
          {references.length === 1 ? "1 thing still uses" : `${references.length} things still use`} this item and will break.
          Remove them first, or force delete if that breakage is intentional.
        </p>
      </div>
      <div className="mt-3 max-h-48 space-y-2 overflow-y-auto pr-1">
        {references.map((reference) => (
          <div key={`${reference.source}:${reference.referenceId}`} className="rounded-md border border-border bg-background/70 px-3 py-2 text-xs">
            <div className="font-medium text-foreground">{reference.source.replaceAll("-", " ")}</div>
            <div className="mt-0.5 break-words text-muted-foreground">{reference.location}</div>
            {reference.purpose ? <div className="mt-0.5 break-words text-muted-foreground">{reference.purpose}</div> : null}
          </div>
        ))}
      </div>
    </div>
  );
}
