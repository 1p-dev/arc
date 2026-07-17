import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import {
  ArrowLeft,
  FileKey2,
  Folder,
  KeyRound,
  Loader2,
  ShieldCheck,
  Trash2,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import {
  createVaultApi,
  type VaultAction,
  type VaultGrant,
  type VaultPrincipalType,
  type VaultRef,
} from "@/gateway/vaultApi";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

const VAULT_ITEM_ASSIST_DEF = defineAssist({
  id: "settings-vault-item",
  title: "Vault item details",
  coverage: {
    level: "partial",
    notes: "This page manages metadata and grants, but cannot reveal the stored value.",
  },
  summary:
    "Vault item details show encrypted-item metadata, project ownership and explicit use/read grants. Trusted agents can discover names and descriptions; secret use still requires a matching grant. Sandboxed and passthrough agents remain excluded.",
  skills: ["ui-vault"],
  panel: {
    title: "Vault access",
    placeholder: "Ask about this item or its grants…",
  },
});

function vaultRef(id: string): VaultRef {
  return { source: "vault", provider: "easy", id };
}

function formatDate(value?: number): string {
  if (!value) return "Never";
  return new Date(value).toLocaleString();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function usefulActions(grant: VaultGrant): string {
  const actions = grant.actions.filter((action) => action !== "discover");
  return actions.length > 0 ? actions.join(", ") : "Metadata only (now implicit)";
}

type AdditionalPrincipal = Exclude<VaultPrincipalType, "operator" | "project">;

export function VaultItemDetails({ itemId }: { itemId: string }) {
  useAssistDefinition(VAULT_ITEM_ASSIST_DEF, "page");
  const navigate = useNavigate();
  const gateway = useGateway();
  const { projects, selectedProject, selectedProjectId } = useProject();
  const api = useMemo(
    () => createVaultApi(gateway, { projectId: selectedProjectId }),
    [gateway, selectedProjectId],
  );
  const ref = useMemo(() => vaultRef(itemId), [itemId]);
  const projectNames = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );
  const projectOptions = useMemo(() => {
    if (projects.some((project) => project.id === selectedProjectId)) return projects;
    return [
      {
        id: selectedProjectId,
        name: selectedProject?.name ?? selectedProjectId,
      },
      ...projects,
    ];
  }, [projects, selectedProject, selectedProjectId]);
  const [grantProjectId, setGrantProjectId] = useState(selectedProjectId);
  const [projectRead, setProjectRead] = useState(false);
  const [principalType, setPrincipalType] = useState<AdditionalPrincipal>("agent");
  const [principalId, setPrincipalId] = useState("");
  const [principalRead, setPrincipalRead] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    setGrantProjectId(selectedProjectId);
  }, [itemId, selectedProjectId]);

  const details = useQuery({
    queryKey: ["vault", "item", itemId, selectedProjectId],
    queryFn: async () => {
      const [item, grants] = await Promise.all([api.item(ref), api.grants(ref)]);
      return { item, grants };
    },
    staleTime: 5_000,
    retry: 1,
  });

  async function grant(
    type: VaultPrincipalType,
    id: string | undefined,
    allowRead: boolean,
  ) {
    const actions: VaultAction[] = type === "integration"
      ? ["use"]
      : allowRead
        ? ["use", "read"]
        : ["use"];
    setBusy(`grant:${type}:${id ?? "all"}`);
    try {
      await api.grant(ref, type, actions, id);
      await details.refetch();
      toast.success(type === "project" ? "Project access granted" : "Access granted");
    } catch (error) {
      toast.error(`Couldn't grant access: ${errorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  }

  async function revoke(grantId: string) {
    setBusy(`revoke:${grantId}`);
    try {
      await api.revoke(grantId);
      await details.refetch();
      toast.success("Access revoked");
    } catch (error) {
      toast.error(`Couldn't revoke access: ${errorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  }

  if (details.isPending) {
    return (
      <div className="flex min-h-56 items-center justify-center rounded-xl border border-border bg-card text-sm text-muted-foreground">
        <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Loading vault item…
      </div>
    );
  }

  if (details.error || !details.data) {
    return (
      <div className="rounded-xl border border-destructive/30 bg-card p-6">
        <h1 className="text-lg font-semibold">Vault item unavailable</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {details.error ? errorMessage(details.error) : "The item could not be loaded."}
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button className="min-h-11" variant="outline" onClick={() => navigate("/manage/vault")}>
            <ArrowLeft /> Back to vault
          </Button>
          <Button className="min-h-11" onClick={() => void details.refetch()}>Try again</Button>
        </div>
      </div>
    );
  }

  const { item, grants } = details.data;
  const ownerProject = item.projectId
    ? projectNames.get(item.projectId) ?? item.projectId
    : "Unassigned legacy item";
  const needsPrincipalId = principalType === "agent" || principalType === "integration";
  const principalCanRead = principalType !== "integration" && principalType !== "main-agent";

  function grantLabel(grantRecord: VaultGrant): string {
    if (grantRecord.principalType === "project" && grantRecord.principalId) {
      return `Project · ${projectNames.get(grantRecord.principalId) ?? grantRecord.principalId}`;
    }
    if (grantRecord.principalType === "trusted-agents") return "All trusted agents";
    if (grantRecord.principalType === "main-agent") return "Main agent";
    return `${grantRecord.principalType}${grantRecord.principalId ? ` · ${grantRecord.principalId}` : ""}`;
  }

  return (
    <div className="space-y-6">
      <Button
        className="min-h-11 sm:min-h-8"
        size="sm"
        variant="ghost"
        onClick={() => navigate("/manage/vault")}
      >
        <ArrowLeft /> Back to vault
      </Button>

      <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
        <div className="flex items-start gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground">
            <FileKey2 className="h-5 w-5" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="break-words text-xl font-semibold">{item.metadata.title}</h1>
              <Badge variant={item.status === "active" ? "running" : "idle"}>{item.status}</Badge>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              {item.metadata.description ?? "No description supplied."}
            </p>
          </div>
        </div>

        <dl className="mt-5 grid gap-3 rounded-xl border border-border/70 bg-muted/20 p-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <dt className="text-xs text-muted-foreground">Owning project</dt>
            <dd className="mt-1 break-words font-medium">{ownerProject}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Created</dt>
            <dd className="mt-1 font-medium">{formatDate(item.createdAt)}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Updated</dt>
            <dd className="mt-1 font-medium">{formatDate(item.updatedAt)}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Reference</dt>
            <dd className="mt-1 break-all font-mono text-xs">{item.ref.id}</dd>
          </div>
        </dl>

        {(item.metadata.tags.length > 0 || item.metadata.aliases.length > 0) && (
          <div className="mt-4 flex flex-wrap gap-1.5">
            {item.metadata.tags.map((tag) => <Badge key={`tag:${tag}`} variant="secondary">{tag}</Badge>)}
            {item.metadata.aliases.map((alias) => <Badge key={`alias:${alias}`} variant="outline">{alias}</Badge>)}
          </div>
        )}
      </section>

      <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
        <div className="flex items-start gap-3">
          <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
          <div>
            <h2 className="text-base font-semibold">Access boundary</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Every trusted ordinary agent can search this item's name and description. Using it requires an explicit use grant. Reading its value requires a separate read grant. Sandboxed and passthrough agents cannot access this vault surface.
            </p>
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
        <div className="flex items-center gap-2">
          <Folder className="h-5 w-5 text-primary" />
          <h2 className="text-base font-semibold">Grant project access</h2>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          The current project is selected by default. Choose any project to grant its agents use access.
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
          <label className="space-y-1.5 text-sm">
            <span className="font-medium">Project</span>
            <Select value={grantProjectId} onValueChange={setGrantProjectId}>
              <SelectTrigger className="min-h-11"><SelectValue /></SelectTrigger>
              <SelectContent>
                {projectOptions.map((project) => (
                  <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <Button
            className="min-h-11"
            disabled={!grantProjectId || busy !== null}
            onClick={() => void grant("project", grantProjectId, projectRead)}
          >
            {busy === `grant:project:${grantProjectId}` ? <Loader2 className="animate-spin" /> : <KeyRound />}
            Grant project
          </Button>
        </div>
        <label className="mt-3 flex min-h-11 items-center gap-2 text-sm text-muted-foreground">
          <Checkbox checked={projectRead} onCheckedChange={(checked) => setProjectRead(checked === true)} />
          Also let project agents read the value. Leave off for keys, passwords and private keys.
        </label>
      </section>

      <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
        <div className="flex items-center gap-2">
          <Users className="h-5 w-5 text-primary" />
          <h2 className="text-base font-semibold">Grant other access</h2>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          Grant one agent or integration, or allow every trusted ordinary agent to use the item.
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-[180px_minmax(0,1fr)_auto] sm:items-end">
          <label className="space-y-1.5 text-sm">
            <span className="font-medium">Audience</span>
            <Select
              value={principalType}
              onValueChange={(value) => setPrincipalType(value as AdditionalPrincipal)}
            >
              <SelectTrigger className="min-h-11"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="agent">Agent</SelectItem>
                <SelectItem value="integration">Integration</SelectItem>
                <SelectItem value="trusted-agents">All trusted agents</SelectItem>
              </SelectContent>
            </Select>
          </label>
          {needsPrincipalId ? (
            <label className="space-y-1.5 text-sm">
              <span className="font-medium">{principalType === "agent" ? "Agent ID" : "Integration ID"}</span>
              <Input
                className="min-h-11"
                value={principalId}
                onChange={(event) => setPrincipalId(event.target.value)}
                autoComplete="off"
                placeholder={principalType === "integration" ? "provider:openai" : "worker-agent"}
              />
            </label>
          ) : <div />}
          <Button
            className="min-h-11"
            disabled={busy !== null || (needsPrincipalId && !principalId.trim())}
            onClick={() => void grant(principalType, principalId.trim() || undefined, principalRead)}
          >
            {busy === `grant:${principalType}:${principalId.trim() || "all"}` ? <Loader2 className="animate-spin" /> : <KeyRound />}
            Grant access
          </Button>
        </div>
        {principalCanRead && (
          <label className="mt-3 flex min-h-11 items-center gap-2 text-sm text-muted-foreground">
            <Checkbox checked={principalRead} onCheckedChange={(checked) => setPrincipalRead(checked === true)} />
            Also allow the model to read the value.
          </label>
        )}
      </section>

      <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
        <h2 className="text-base font-semibold">Current grants</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Main-agent management authority and trusted-agent metadata discovery are implicit, so they do not need grant rows.
        </p>
        <div className="mt-4 space-y-2">
          {grants.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">
              No explicit use or read grants.
            </div>
          ) : grants.map((grantRecord) => (
            <div
              key={grantRecord.id}
              className="flex flex-col gap-3 rounded-xl border border-border px-3 py-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0">
                <div className="break-words text-sm font-medium">{grantLabel(grantRecord)}</div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {usefulActions(grantRecord)} · granted {formatDate(grantRecord.createdAt)}
                  {grantRecord.expiresAt ? ` · expires ${formatDate(grantRecord.expiresAt)}` : ""}
                </div>
              </div>
              <Button
                className="min-h-11 shrink-0 text-destructive hover:text-destructive sm:min-h-9"
                size="sm"
                variant="ghost"
                disabled={busy !== null}
                onClick={() => void revoke(grantRecord.id)}
              >
                {busy === `revoke:${grantRecord.id}` ? <Loader2 className="animate-spin" /> : <Trash2 />}
                Revoke
              </Button>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
