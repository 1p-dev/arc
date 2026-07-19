import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import {
  Activity,
  ArrowLeft,
  Check,
  FileKey2,
  Folder,
  KeyRound,
  Link2,
  Loader2,
  ShieldCheck,
  Trash2,
  Users,
  X,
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
  type VaultUsePolicy,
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

function policySummary(policy: VaultUsePolicy): string {
  if (policy.protocol === "ssh-sign") {
    return `SSH signing · ${policy.users.join(", ")} @ ${policy.hosts.join(", ")}`;
  }
  if (policy.protocol === "command") {
    return "Command reference replacement";
  }
  return `${policy.methods.join(", ")} · ${policy.scheme}://${policy.host}:${policy.port}${policy.pathPrefixes.join(", ")}`;
}

type AdditionalPrincipal = Extract<VaultPrincipalType, "agent" | "trusted-agents">;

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
      const [item, grants, bindings, requests, sessions] = await Promise.all([
        api.item(ref),
        api.grants(ref),
        api.bindings(ref),
        api.requests(),
        api.sessions(),
      ]);
      return {
        item,
        grants,
        bindings,
        requests: requests.filter((request) => request.itemId === itemId),
        sessions: sessions.filter((session) => session.itemId === itemId),
      };
    },
    staleTime: 5_000,
    retry: 1,
  });

  async function grant(type: VaultPrincipalType, id: string | undefined, allowRead: boolean) {
    const actions: VaultAction[] = allowRead ? ["discover", "read"] : ["discover"];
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

  async function revokeBinding(bindingId: string) {
    setBusy(`binding:${bindingId}`);
    try {
      await api.revokeBinding(bindingId);
      await details.refetch();
      toast.success("Broker permission revoked");
    } catch (error) {
      toast.error(`Couldn't revoke broker permission: ${errorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  }

  async function decideRequest(requestId: string, decision: "approve" | "deny") {
    setBusy(`request:${requestId}:${decision}`);
    try {
      await api.decideRequest(requestId, decision);
      await details.refetch();
      toast.success(decision === "approve" ? "Broker permission approved" : "Request denied");
    } catch (error) {
      toast.error(`Couldn't ${decision} request: ${errorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  }

  async function revokeSession(sessionId: string) {
    setBusy(`session:${sessionId}`);
    try {
      await api.revokeSession(sessionId);
      await details.refetch();
      toast.success("Broker session released");
    } catch (error) {
      toast.error(`Couldn't release broker session: ${errorMessage(error)}`);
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
          <Button className="min-h-11" onClick={() => void details.refetch()}>
            Try again
          </Button>
        </div>
      </div>
    );
  }

  const { item, grants, bindings, requests, sessions } = details.data;
  const ownerProject = item.projectId
    ? (projectNames.get(item.projectId) ?? item.projectId)
    : "Unassigned legacy item";
  const needsPrincipalId = principalType === "agent";
  const canReadValue = item.metadata.kind === "secure-note";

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
              {item.metadata.exposure === "legacy-exposed" && (
                <Badge variant="warn">Legacy (agent-readable)</Badge>
              )}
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
            {item.metadata.tags.map((tag) => (
              <Badge key={`tag:${tag}`} variant="secondary">
                {tag}
              </Badge>
            ))}
            {item.metadata.aliases.map((alias) => (
              <Badge key={`alias:${alias}`} variant="outline">
                {alias}
              </Badge>
            ))}
          </div>
        )}
      </section>

      <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
        <div className="flex items-start gap-3">
          <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
          <div>
            <h2 className="text-base font-semibold">Access boundary</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {item.metadata.exposure === "legacy-exposed"
                ? "This item has a vault copy, but an older ENV or file source remains readable to its legacy consumers. Convert and test every consumer before retiring that source."
                : "Agents can find this item by name or description. An approved command receives the value only when it starts; structured access can be limited to an exact destination."}
            </p>
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
        <div className="flex flex-wrap items-center gap-2">
          <ShieldCheck className="h-5 w-5 text-primary" />
          <h2 className="text-base font-semibold">Use requests</h2>
          {requests.some((request) => request.status === "pending") && (
            <Badge variant="warn">
              {requests.filter((request) => request.status === "pending").length} pending
            </Badge>
          )}
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          Approving allows the policy shown below. Command access supplies the value to the approved child process; structured access can enforce an exact destination.
        </p>
        <div className="mt-4 space-y-3">
          {requests.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">
              No use requests for this item in the current project.
            </div>
          ) : (
            requests.map((request) => (
              <div key={request.id} className="rounded-xl border border-border p-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="break-words text-sm font-medium">
                        {request.agentId ?? request.principalId ?? request.principalType}
                      </span>
                      <Badge
                        variant={
                          request.status === "pending"
                            ? "warn"
                            : request.status === "approved"
                              ? "done"
                              : "idle"
                        }
                      >
                        {request.status}
                      </Badge>
                    </div>
                    <p className="mt-1 break-words text-sm text-muted-foreground">
                      {request.purpose}
                    </p>
                    <div className="mt-2 break-all font-mono text-xs text-muted-foreground">
                      {policySummary(request.policy)}
                    </div>
                    <div className="mt-2 text-xs text-muted-foreground">
                      Consumer {request.consumer} · requested {formatDate(request.createdAt)} ·
                      expires {formatDate(request.expiresAt)}
                    </div>
                  </div>
                  {request.status === "pending" && (
                    <div className="flex shrink-0 gap-2">
                      <Button
                        className="min-h-11 sm:min-h-9"
                        size="sm"
                        variant="outline"
                        disabled={busy !== null}
                        onClick={() => void decideRequest(request.id, "deny")}
                      >
                        {busy === `request:${request.id}:deny` ? (
                          <Loader2 className="animate-spin" />
                        ) : (
                          <X />
                        )}
                        Deny
                      </Button>
                      <Button
                        className="min-h-11 sm:min-h-9"
                        size="sm"
                        disabled={busy !== null}
                        onClick={() => void decideRequest(request.id, "approve")}
                      >
                        {busy === `request:${request.id}:approve` ? (
                          <Loader2 className="animate-spin" />
                        ) : (
                          <Check />
                        )}
                        Approve
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
        <div className="flex items-center gap-2">
          <Link2 className="h-5 w-5 text-primary" />
          <h2 className="text-base font-semibold">Broker permissions</h2>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          These exact policies can use the item without another approval until revoked or expired.
        </p>
        <div className="mt-4 space-y-3">
          {bindings.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">
              No broker permissions.
            </div>
          ) : (
            bindings.map((binding) => {
              const inactive =
                binding.revokedAt !== undefined ||
                (binding.expiresAt !== undefined && binding.expiresAt <= Date.now());
              return (
                <div
                  key={binding.id}
                  className="flex flex-col gap-3 rounded-xl border border-border p-4 sm:flex-row sm:items-start sm:justify-between"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="break-words text-sm font-medium">
                        {binding.principalId ?? binding.principalType}
                      </span>
                      <Badge variant={inactive ? "idle" : "done"}>
                        {inactive ? "inactive" : "active"}
                      </Badge>
                    </div>
                    <p className="mt-1 break-words text-sm text-muted-foreground">
                      {binding.purpose}
                    </p>
                    <div className="mt-2 break-all font-mono text-xs text-muted-foreground">
                      {policySummary(binding.policy)}
                    </div>
                    <div className="mt-2 text-xs text-muted-foreground">
                      Consumer {binding.consumer} · project{" "}
                      {binding.projectId
                        ? (projectNames.get(binding.projectId) ?? binding.projectId)
                        : "global"}{" "}
                      · created {formatDate(binding.createdAt)}
                    </div>
                  </div>
                  {!inactive && (
                    <Button
                      className="min-h-11 shrink-0 text-destructive hover:text-destructive sm:min-h-9"
                      size="sm"
                      variant="ghost"
                      disabled={busy !== null}
                      onClick={() => void revokeBinding(binding.id)}
                    >
                      {busy === `binding:${binding.id}` ? (
                        <Loader2 className="animate-spin" />
                      ) : (
                        <Trash2 />
                      )}
                      Revoke
                    </Button>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>

      {sessions.length > 0 && (
        <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
          <div className="flex items-center gap-2">
            <Activity className="h-5 w-5 text-primary" />
            <h2 className="text-base font-semibold">Active broker sessions</h2>
          </div>
          <div className="mt-4 space-y-2">
            {sessions.map((session) => (
              <div
                key={session.id}
                className="flex flex-col gap-3 rounded-xl border border-border px-3 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <div className="break-words font-medium">
                    {session.agentId ?? session.principalId} · {session.consumer}
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    Last used {formatDate(session.lastUsedAt)} · idle expiry{" "}
                    {formatDate(session.idleExpiresAt)} · absolute expiry{" "}
                    {formatDate(session.expiresAt)}
                  </div>
                </div>
                <Button
                  className="min-h-11 shrink-0 text-destructive hover:text-destructive sm:min-h-9"
                  size="sm"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() => void revokeSession(session.id)}
                >
                  {busy === `session:${session.id}` ? (
                    <Loader2 className="animate-spin" />
                  ) : (
                    <Trash2 />
                  )}
                  Release
                </Button>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
        <div className="flex items-center gap-2">
          <Folder className="h-5 w-5 text-primary" />
          <h2 className="text-base font-semibold">Share with a project</h2>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          The current project is selected by default. Sharing lets its agents find this item's
          metadata. They must still request approval for each exact use policy.
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
          <label className="space-y-1.5 text-sm">
            <span className="font-medium">Project</span>
            <Select value={grantProjectId} onValueChange={setGrantProjectId}>
              <SelectTrigger className="min-h-11">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {projectOptions.map((project) => (
                  <SelectItem key={project.id} value={project.id}>
                    {project.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <Button
            className="min-h-11"
            disabled={!grantProjectId || busy !== null}
            onClick={() => void grant("project", grantProjectId, projectRead)}
          >
            {busy === `grant:project:${grantProjectId}` ? (
              <Loader2 className="animate-spin" />
            ) : (
              <KeyRound />
            )}
            Share metadata
          </Button>
        </div>
        {canReadValue && (
          <label className="mt-3 flex min-h-11 items-center gap-2 text-sm text-muted-foreground">
            <Checkbox
              checked={projectRead}
              onCheckedChange={(checked) => setProjectRead(checked === true)}
            />
            Also allow agents in this project to read this secure note.
          </label>
        )}
      </section>

      <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
        <div className="flex items-center gap-2">
          <Users className="h-5 w-5 text-primary" />
          <h2 className="text-base font-semibold">Share with agents</h2>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          Share metadata with one agent or every trusted ordinary agent. Exact credential use is
          approved from the requests below.
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-[180px_minmax(0,1fr)_auto] sm:items-end">
          <label className="space-y-1.5 text-sm">
            <span className="font-medium">Audience</span>
            <Select
              value={principalType}
              onValueChange={(value) => setPrincipalType(value as AdditionalPrincipal)}
            >
              <SelectTrigger className="min-h-11">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="agent">Agent</SelectItem>
                <SelectItem value="trusted-agents">All trusted agents</SelectItem>
              </SelectContent>
            </Select>
          </label>
          {needsPrincipalId ? (
            <label className="space-y-1.5 text-sm">
              <span className="font-medium">Agent ID</span>
              <Input
                className="min-h-11"
                value={principalId}
                onChange={(event) => setPrincipalId(event.target.value)}
                autoComplete="off"
                placeholder="worker-agent"
              />
            </label>
          ) : (
            <div />
          )}
          <Button
            className="min-h-11"
            disabled={busy !== null || (needsPrincipalId && !principalId.trim())}
            onClick={() =>
              void grant(principalType, principalId.trim() || undefined, principalRead)
            }
          >
            {busy === `grant:${principalType}:${principalId.trim() || "all"}` ? (
              <Loader2 className="animate-spin" />
            ) : (
              <KeyRound />
            )}
            Share metadata
          </Button>
        </div>
        {canReadValue && (
          <label className="mt-3 flex min-h-11 items-center gap-2 text-sm text-muted-foreground">
            <Checkbox
              checked={principalRead}
              onCheckedChange={(checked) => setPrincipalRead(checked === true)}
            />
            Also allow the selected agents to read this secure note.
          </label>
        )}
      </section>

      <section className="rounded-xl border border-border bg-card p-4 sm:p-6">
        <h2 className="text-base font-semibold">Current grants</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Metadata shares and use capabilities are listed here. A use capability still needs a
          matching broker permission above.
        </p>
        <div className="mt-4 space-y-2">
          {grants.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">
              No explicit use or read grants.
            </div>
          ) : (
            grants.map((grantRecord) => (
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
                  {busy === `revoke:${grantRecord.id}` ? (
                    <Loader2 className="animate-spin" />
                  ) : (
                    <Trash2 />
                  )}
                  Revoke
                </Button>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
