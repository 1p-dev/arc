import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  FileKey2,
  History,
  KeyRound,
  Loader2,
  LockKeyhole,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  RotateCw,
  Search,
  ShieldCheck,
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import {
  VAULT_ITEM_KINDS,
  createVaultApi,
  type VaultAction,
  type VaultApi,
  type VaultAuditRecord,
  type VaultGrant,
  type VaultItem,
  type VaultItemKind,
  type VaultItemMetadata,
  type VaultMigrationStatus,
  type VaultPrincipalType,
  type VaultRuntimeStatus,
} from "@/gateway/vaultApi";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition, type AssistSurface } from "@/site-assist/SiteAssistContext";

const VAULT_ASSIST_DEF = defineAssist({
  id: "settings-vault",
  title: "Vault",
  coverage: {
    level: "partial",
    notes:
      "The page manages encrypted items, access and migration metadata. It deliberately cannot reveal stored values.",
  },
  summary:
    "Settings → Vault: encrypted credentials and secure notes, searchable metadata, agent and integration access, legacy migration review, key status and redacted audit history. Stored values are never returned to this page.",
  skills: ["ui-vault"],
  panel: {
    title: "Vault",
    placeholder: "Ask about credentials or vault migration…",
  },
});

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
  const actionLabel = mode === "create" ? "Add item" : mode === "rotate" ? "Save new version" : "Save metadata";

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
      toast.success(mode === "create" ? "Secure item added" : mode === "rotate" ? "Secure item rotated" : "Metadata updated");
    } catch (error) {
      toast.error(`Vault update failed: ${errorMessage(error)}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {mode === "create" ? "Add secure item" : mode === "rotate" ? "Rotate secure item" : "Edit secure item"}
          </DialogTitle>
          <DialogDescription>
            {mode === "edit"
              ? "Edit searchable metadata. The stored value is not loaded into this page."
              : "The value is sent over the authenticated connection, encrypted at rest and never displayed again."}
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
              <span className="block text-xs text-muted-foreground">Names agents might search for.</span>
            </label>
          </div>

          {requiresMaterial && (
            <label className="block space-y-1.5 text-sm">
              <span className="flex items-center justify-between gap-2 font-medium">
                <span>Secure value</span>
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
              <span className="block text-xs text-muted-foreground">This page does not retain or reveal the value after saving.</span>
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

function AccessDialog({
  api,
  item,
  open,
  onOpenChange,
}: {
  api: VaultApi;
  item: VaultItem | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [grants, setGrants] = useState<VaultGrant[]>([]);
  const [loading, setLoading] = useState(false);
  const [principalType, setPrincipalType] = useState<VaultPrincipalType>("agent");
  const [principalId, setPrincipalId] = useState("");
  const [allowRead, setAllowRead] = useState(false);

  const load = useCallback(async () => {
    if (!item) return;
    setLoading(true);
    try {
      setGrants(await api.grants(item.ref));
    } catch (error) {
      toast.error(`Couldn't load access: ${errorMessage(error)}`);
    } finally {
      setLoading(false);
    }
  }, [api, item]);

  useEffect(() => {
    if (open) void load();
  }, [load, open]);

  if (!item) return null;

  async function grant(type: VaultPrincipalType, id?: string, read = false) {
    const actions: VaultAction[] = type === "integration"
      ? ["use"]
      : read
        ? ["discover", "use", "read"]
        : ["discover", "use"];
    try {
      await api.grant(item!.ref, type, actions, id);
      await load();
      toast.success(type === "trusted-agents" ? "Shared with all trusted agents" : "Access granted");
    } catch (error) {
      toast.error(`Couldn't grant access: ${errorMessage(error)}`);
    }
  }

  async function revoke(grantId: string) {
    try {
      await api.revoke(grantId);
      await load();
      toast.success("Access revoked");
    } catch (error) {
      toast.error(`Couldn't revoke access: ${errorMessage(error)}`);
    }
  }

  const needsId = ["agent", "project", "integration"].includes(principalType);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Access to {item.metadata.title}</DialogTitle>
          <DialogDescription>Grant use without revealing values. Sandboxed and passthrough agents are always excluded.</DialogDescription>
        </DialogHeader>

        <div className="rounded-xl border border-border bg-muted/30 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-sm font-medium">All trusted agents</div>
              <div className="text-xs text-muted-foreground">Lets every ordinary agent find and use this item.</div>
            </div>
            <Button size="sm" variant="outline" onClick={() => void grant("trusted-agents", undefined, item.metadata.kind === "secure-note")}>
              <Users /> Share with all agents
            </Button>
          </div>
        </div>

        <div className="space-y-3 rounded-xl border border-border p-4">
          <div className="text-sm font-medium">Add specific access</div>
          <div className="grid gap-3 sm:grid-cols-[170px_1fr]">
            <Select value={principalType} onValueChange={(value) => setPrincipalType(value as VaultPrincipalType)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="agent">Agent</SelectItem>
                <SelectItem value="project">Project</SelectItem>
                <SelectItem value="integration">Integration</SelectItem>
                <SelectItem value="main-agent">Main agent</SelectItem>
              </SelectContent>
            </Select>
            {needsId ? (
              <Input value={principalId} onChange={(event) => setPrincipalId(event.target.value)} autoComplete="off" placeholder={principalType === "integration" ? "provider:openai" : `${principalType} ID`} />
            ) : <div />}
          </div>
          {principalType !== "integration" && (
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <Checkbox checked={allowRead} onCheckedChange={(checked) => setAllowRead(checked === true)} />
              Allow the model to read the value. Leave off for API keys and passwords.
            </label>
          )}
          <Button size="sm" onClick={() => void grant(principalType, principalId.trim() || undefined, allowRead)} disabled={needsId && !principalId.trim()}>
            Grant access
          </Button>
        </div>

        <div className="space-y-2">
          <div className="text-sm font-medium">Current grants</div>
          {loading ? (
            <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading access…</div>
          ) : grants.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">Private to the operator and main agent.</div>
          ) : (
            grants.map((grantRecord) => (
              <div key={grantRecord.id} className="flex items-center justify-between gap-3 rounded-xl border border-border px-3 py-2">
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">{grantRecord.principalType}{grantRecord.principalId ? ` · ${grantRecord.principalId}` : ""}</div>
                  <div className="text-xs text-muted-foreground">{grantRecord.actions.join(", ")}</div>
                </div>
                <Button size="sm" variant="ghost" onClick={() => void revoke(grantRecord.id)}>Revoke</Button>
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ItemRow({
  item,
  api,
  onChanged,
  onEdit,
  onRotate,
  onAccess,
  onDelete,
}: {
  item: VaultItem;
  api: VaultApi;
  onChanged: () => Promise<void>;
  onEdit: () => void;
  onRotate: () => void;
  onAccess: () => void;
  onDelete: () => void;
}) {
  const [busy, setBusy] = useState(false);

  async function setEnabled(enabled: boolean) {
    setBusy(true);
    try {
      await api.setEnabled(item.ref, enabled);
      await onChanged();
      toast.success(enabled ? "Secure item enabled" : "Secure item disabled");
    } catch (error) {
      toast.error(`Couldn't update item: ${errorMessage(error)}`);
    } finally {
      setBusy(false);
    }
  }

  const conflict = item.metadata.provenance?.conflictGroupId;
  return (
    <article
      role="listitem"
      className="rounded-xl border border-border bg-card p-4 shadow-sm [content-visibility:auto] [contain-intrinsic-size:0_220px]"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <FileKey2 className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate text-sm font-semibold text-foreground">{item.metadata.title}</h3>
            <Badge variant={item.status === "active" ? "running" : "idle"}>{item.status}</Badge>
            {conflict && <Badge variant="warn"><AlertTriangle /> Collision</Badge>}
          </div>
            <div className="mt-1 truncate text-xs text-muted-foreground">
              {KIND_LABELS[item.metadata.kind]} · version {item.currentVersion} · ID {item.ref.id.slice(0, 8)}
            </div>
          </div>
        </div>
      </div>

      {item.metadata.description && <p className="mt-3 text-sm text-muted-foreground">{item.metadata.description}</p>}

      {(item.metadata.tags.length > 0 || item.metadata.aliases.length > 0) && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {item.metadata.tags.map((tag) => <Badge key={`tag:${tag}`} variant="secondary">{tag}</Badge>)}
          {item.metadata.aliases.slice(0, 4).map((alias) => <Badge key={`alias:${alias}`} variant="outline">{alias}</Badge>)}
          {item.metadata.aliases.length > 4 && <Badge variant="outline">+{item.metadata.aliases.length - 4} aliases</Badge>}
        </div>
      )}

      {item.metadata.provenance && (
        <div className="mt-3 rounded-lg bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          Source: {item.metadata.provenance.sourceName ?? item.metadata.provenance.sourceType}
          {item.metadata.provenance.provider ? ` · ${item.metadata.provenance.provider}` : ""}
          {item.metadata.provenance.accountHint ? ` · ${item.metadata.provenance.accountHint}` : ""}
        </div>
      )}

      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs sm:grid-cols-4">
        <div>
          <dt className="text-muted-foreground">Created</dt>
          <dd className="mt-0.5 font-medium text-foreground">{formatDate(item.createdAt)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Updated</dt>
          <dd className="mt-0.5 font-medium text-foreground">{formatDate(item.updatedAt)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Expires</dt>
          <dd className="mt-0.5 font-medium text-foreground">{formatDate(item.expiresAt)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Reference</dt>
          <dd className="mt-0.5 truncate font-mono text-foreground" title={item.ref.id}>{item.ref.id}</dd>
        </div>
      </dl>

      <div className="mt-4 flex flex-wrap gap-2">
        <Button className="min-h-11 sm:min-h-8" size="sm" variant="outline" onClick={onEdit} disabled={busy}><Pencil /> Edit</Button>
        <Button className="min-h-11 sm:min-h-8" size="sm" variant="outline" onClick={onRotate} disabled={busy}><RotateCw /> Rotate</Button>
        <Button className="min-h-11 sm:min-h-8" size="sm" variant="outline" onClick={onAccess} disabled={busy}><Users /> Access</Button>
        <Button className="min-h-11 sm:min-h-8" size="sm" variant="ghost" onClick={() => void setEnabled(item.status !== "active")} disabled={busy}>
          <Power /> {item.status === "active" ? "Disable" : "Enable"}
        </Button>
        <Button size="sm" variant="ghost" className="min-h-11 text-destructive hover:text-destructive sm:min-h-8" onClick={onDelete} disabled={busy}>
          <Trash2 /> Delete
        </Button>
      </div>
    </article>
  );
}

function MigrationPanel({
  migration,
  busy,
  onRefresh,
  onImport,
  onCutover,
}: {
  migration: VaultMigrationStatus | null;
  busy: boolean;
  onRefresh: () => Promise<void>;
  onImport: () => Promise<void>;
  onCutover: () => Promise<void>;
}) {
  const summary = migrationSummary(migration);
  const needsAttention = summary.ready + summary.review + summary.conflicts + summary.failed;
  return (
    <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-primary" />
            <h2 className="text-base font-semibold">Legacy migration</h2>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">Dry-run discovery never returns values. Import copies first; cutover removes owned plaintext only after verification.</p>
        </div>
        <Badge variant={needsAttention ? "warn" : "done"}>{needsAttention ? `${needsAttention} need review` : "No pending findings"}</Badge>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-5">
        {[
          ["Ready", summary.ready],
          ["Review", summary.review],
          ["Collisions", summary.conflicts],
          ["Imported", summary.imported],
          ["Failed", summary.failed],
        ].map(([label, value]) => (
          <div key={label} className="rounded-lg border border-border bg-muted/20 px-3 py-2">
            <div className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div>
            <div className="text-lg font-semibold tabular-nums">{value}</div>
          </div>
        ))}
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => void onRefresh()} disabled={busy}><RefreshCw className={busy ? "animate-spin" : ""} /> Refresh report</Button>
        <Button size="sm" variant="outline" onClick={() => void onImport()} disabled={busy || summary.ready === 0}>Import safely</Button>
        <Button size="sm" variant="outline" onClick={() => void onCutover()} disabled={busy || !migration}>Cut over verified sources</Button>
      </div>

      {(summary.review > 0 || summary.conflicts > 0) && (
        <div className="mt-4 flex gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>Ambiguous values stay separate. Use source and account metadata to label and test each candidate; do not overwrite one or restore an environment fallback.</span>
        </div>
      )}
    </section>
  );
}

function AuditPanel({ records }: { records: VaultAuditRecord[] }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? records : records.slice(0, 8);
  return (
    <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <History className="h-5 w-5 text-muted-foreground" />
          <div>
            <h2 className="text-base font-semibold">Redacted audit</h2>
            <p className="text-xs text-muted-foreground">Access decisions and changes. Secret values are never logged.</p>
          </div>
        </div>
        {records.length > 8 && <Button size="sm" variant="ghost" onClick={() => setExpanded((value) => !value)}>{expanded ? "Show less" : `Show all ${records.length}`}</Button>}
      </div>
      <div className="mt-4 space-y-2">
        {visible.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">No audit records yet.</div>
        ) : visible.map((record) => (
          <div key={record.id} className="grid gap-1 rounded-lg border border-border px-3 py-2 text-xs sm:grid-cols-[160px_1fr_auto] sm:items-center">
            <span className="text-muted-foreground">{formatDate(record.timestamp)}</span>
            <span className="truncate"><span className="font-medium">{record.action}</span> · {record.principalId} · {record.consumer}</span>
            <Badge variant={record.outcome === "allowed" ? "done" : record.outcome === "denied" ? "warn" : "destructive"}>{record.outcome}</Badge>
          </div>
        ))}
      </div>
    </section>
  );
}

export function VaultSection({ assistSurface = "tab" }: { assistSurface?: AssistSurface }) {
  useAssistDefinition(VAULT_ASSIST_DEF, assistSurface);
  const gateway = useGateway();
  const { status: connectionStatus } = useGatewayStatus();
  const api = useMemo(() => createVaultApi(gateway), [gateway]);
  const queryClient = useQueryClient();
  const [runtimeStatus, setRuntimeStatus] = useState<VaultRuntimeStatus | null>(null);
  const [migration, setMigration] = useState<VaultMigrationStatus | null>(null);
  const [audit, setAudit] = useState<VaultAuditRecord[]>([]);
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | VaultItemKind>("all");
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ mode: ItemEditorMode; item?: VaultItem } | null>(null);
  const [accessItem, setAccessItem] = useState<VaultItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<VaultItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const debouncedQuery = useDebouncedValue(query.trim());

  const itemsQuery = useInfiniteQuery({
    queryKey: ["vault", "items", debouncedQuery, kindFilter],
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

  async function deleteItem() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.delete(deleteTarget.ref);
      setDeleteTarget(null);
      await refreshItemsAndOverview();
      toast.success("Secure item deleted");
    } catch (error) {
      toast.error(`Couldn't delete item: ${errorMessage(error)}`);
    } finally {
      setDeleting(false);
    }
  }

  async function runMigration(action: "refresh" | "import" | "cutover") {
    if (action === "import" && !window.confirm("Import discovered legacy credentials into the encrypted vault? Legacy sources will remain unchanged.")) return;
    if (action === "cutover" && !window.confirm("Cut over verified credentials and remove owned plaintext sources where byte verification succeeds?")) return;
    setWorking(true);
    try {
      const result = action === "refresh"
        ? await api.migrationStatus()
        : action === "import"
          ? await api.migrationImport()
          : await api.migrationCutover();
      setMigration(result);
      await refreshItemsAndOverview();
      toast.success(action === "refresh" ? "Migration report refreshed" : action === "import" ? "Legacy credentials imported" : "Verified sources cut over");
    } catch (error) {
      toast.error(`Migration failed: ${errorMessage(error)}`);
    } finally {
      setWorking(false);
    }
  }

  async function reloadKeys() {
    setWorking(true);
    try {
      setRuntimeStatus(await api.reloadKeys());
      await refreshItemsAndOverview();
      toast.success("Vault key provider reloaded");
    } catch (error) {
      toast.error(`Couldn't unlock the vault: ${errorMessage(error)}`);
    } finally {
      setWorking(false);
    }
  }

  if (loading && !runtimeStatus) {
    return <div className="flex min-h-56 items-center justify-center rounded-xl border border-border bg-card"><Loader2 className="mr-2 h-5 w-5 animate-spin" /> Loading vault…</div>;
  }

  if (runtimeStatus?.state === "locked") {
    return (
      <div className="rounded-xl border border-destructive/40 bg-card p-6">
        <div className="flex items-start gap-3">
          <LockKeyhole className="mt-0.5 h-6 w-6 text-destructive" />
          <div className="min-w-0">
            <h2 className="text-lg font-semibold">Vault locked</h2>
            <p className="mt-1 text-sm text-muted-foreground">{runtimeStatus.itemCount} encrypted items are present, but the key provider cannot unlock them: {runtimeStatus.reason.replaceAll("_", " ")}.</p>
            <p className="mt-2 text-xs text-muted-foreground">Restore the separately mounted key or external KMS access. Do not re-enter every credential or place the key beside the database.</p>
            <Button className="mt-4" size="sm" onClick={() => void reloadKeys()} disabled={working}><RefreshCw className={working ? "animate-spin" : ""} /> Reload key provider</Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <KeyRound className="h-6 w-6 text-primary" />
              <h1 className="text-lg font-semibold">Secure vault</h1>
              {runtimeStatus?.state === "unlocked" && <Badge variant="done"><CheckCircle2 /> Unlocked</Badge>}
            </div>
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">Store API keys, private keys, passwords, credential bundles and secure notes. Agents search the metadata they are allowed to see; this page never displays stored values.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button className="min-h-11 sm:min-h-8" size="sm" variant="outline" onClick={() => void refreshItemsAndOverview()} disabled={loading || itemsQuery.isFetching}><RefreshCw className={loading || itemsQuery.isFetching ? "animate-spin" : ""} /> Refresh</Button>
            <Button className="min-h-11 sm:min-h-8" size="sm" onClick={() => setEditor({ mode: "create" })}><Plus /> Add secure item</Button>
          </div>
        </div>

        {runtimeStatus?.state === "unlocked" && (
          <div className="mt-4 grid gap-2 sm:grid-cols-3">
            <div className="rounded-lg border border-border bg-muted/20 px-3 py-2"><div className="text-[11px] uppercase tracking-wide text-muted-foreground">Items</div><div className="text-lg font-semibold">{runtimeStatus.itemCount}</div></div>
            <div className="rounded-lg border border-border bg-muted/20 px-3 py-2"><div className="text-[11px] uppercase tracking-wide text-muted-foreground">Protection</div><div className="truncate text-sm font-medium">{runtimeStatus.protection.replaceAll("_", " ")}</div></div>
            <div className="rounded-lg border border-border bg-muted/20 px-3 py-2"><div className="text-[11px] uppercase tracking-wide text-muted-foreground">Active key</div><div className="truncate font-mono text-sm">{runtimeStatus.activeKeyId}</div></div>
          </div>
        )}
        {loadError && <div className="mt-4 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">{loadError}</div>}
      </section>

      <MigrationPanel migration={migration} busy={working} onRefresh={() => runMigration("refresh")} onImport={() => runMigration("import")} onCutover={() => runMigration("cutover")} />

      <section className="space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold">Secure items</h2>
            <p className="text-xs text-muted-foreground">Search key names, descriptions, tags, aliases and migration provenance. Values are never displayed.</p>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="relative min-w-0 sm:w-72">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <Input
                type="search"
                className="h-11 pl-9 pr-11 sm:h-9"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                aria-label="Search vault key names and metadata"
                autoComplete="off"
                placeholder="Search key names"
              />
              {query ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="absolute right-0 top-1/2 h-11 w-11 -translate-y-1/2 text-muted-foreground hover:text-foreground sm:h-9 sm:w-9"
                  aria-label="Clear vault search"
                  onClick={() => setQuery("")}
                >
                  <X className="h-4 w-4" />
                </Button>
              ) : null}
            </div>
            <Select value={kindFilter} onValueChange={(value) => setKindFilter(value as "all" | VaultItemKind)}>
              <SelectTrigger className="h-11 sm:h-9 sm:w-48"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All types</SelectItem>
                {VAULT_ITEM_KINDS.map((kind) => <SelectItem key={kind} value={kind}>{KIND_LABELS[kind]}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground" aria-live="polite">
          <span>{totalItems} matching item{totalItems === 1 ? "" : "s"}</span>
          {items.length > 0 && totalItems > items.length ? <span>{items.length} loaded</span> : null}
        </div>

        {itemsQuery.error ? (
          <div className="rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
            <p>{errorMessage(itemsQuery.error)}</p>
            <Button className="mt-3 min-h-11" size="sm" variant="outline" onClick={() => void itemsQuery.refetch()}>Try again</Button>
          </div>
        ) : itemsQuery.isPending ? (
          <div className="flex min-h-40 items-center justify-center rounded-xl border border-border bg-card text-sm text-muted-foreground" role="status">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading secure items…
          </div>
        ) : items.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-card px-6 py-12 text-center">
            <LockKeyhole className="mx-auto h-8 w-8 text-muted-foreground" />
            <div className="mt-3 text-sm font-medium">{runtimeStatus?.itemCount === 0 ? "No secure items yet" : "No matching items"}</div>
            <div className="mt-1 text-xs text-muted-foreground">{runtimeStatus?.itemCount === 0 ? "Add an item or import a legacy credential." : "Try another key name, alias, tag or type."}</div>
            {runtimeStatus?.itemCount !== 0 && (query || kindFilter !== "all") ? (
              <Button className="mt-4 min-h-11" size="sm" variant="outline" onClick={() => { setQuery(""); setKindFilter("all"); }}>Clear filters</Button>
            ) : null}
          </div>
        ) : (
          <div className="space-y-3" role="list" aria-label="Vault secure items">
            {items.map((item) => (
              <ItemRow
                key={item.ref.id}
                item={item}
                api={api}
                onChanged={refreshItemsAndOverview}
                onEdit={() => setEditor({ mode: "edit", item })}
                onRotate={() => setEditor({ mode: "rotate", item })}
                onAccess={() => setAccessItem(item)}
                onDelete={() => setDeleteTarget(item)}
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

      <AuditPanel records={audit} />

      <ItemEditorDialog
        api={api}
        mode={editor?.mode ?? "create"}
        item={editor?.item}
        open={editor !== null}
        onOpenChange={(open) => { if (!open) setEditor(null); }}
        onSaved={refreshItemsAndOverview}
      />
      <AccessDialog api={api} item={accessItem} open={accessItem !== null} onOpenChange={(open) => { if (!open) setAccessItem(null); }} />
      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => { if (!open && !deleting) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleteTarget?.metadata.title}?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes every encrypted version and access grant for this item. Integrations using its vault reference will stop working. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={deleting}
              onClick={(event) => {
                event.preventDefault();
                void deleteItem();
              }}
            >
              {deleting ? <Loader2 className="animate-spin" /> : <Trash2 />}
              Delete secure item
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
