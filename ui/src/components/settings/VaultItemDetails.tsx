import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  FileKey2,
  Loader2,
  Plus,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { AgentPicker, AGENT_PICKER_ALL_TRUSTED } from "@/components/AgentPicker";
import { ProjectPicker } from "@/components/ProjectPicker";
import { ProjectAvatar } from "@/components/projects/ProjectAvatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useProject } from "@/contexts/ProjectContext";
import { useSetPageSubtitle } from "@/contexts/PageSubtitleContext";
import { useGateway } from "@/gateway/hooks";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { useAgentsMonitor } from "@/monitors/hooks";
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

function accessSummary(grant: VaultGrant): string {
  if (grant.actions.includes("read")) return "Can find and read the value";
  if (grant.actions.includes("use")) return "Can use the value";
  return "Can find this item";
}

function policySummary(policy: VaultUsePolicy): string {
  if (policy.protocol === "ssh-sign") {
    return `SSH signing · ${policy.users.join(", ")} @ ${policy.hosts.join(", ")}`;
  }
  if (policy.protocol === "command") {
    return "Runs an approved command";
  }
  return `${policy.methods.join(", ")} · ${policy.scheme}://${policy.host}:${policy.port}${policy.pathPrefixes.join(", ")}`;
}

function Section({
  title,
  hint,
  action,
  children,
}: {
  title: ReactNode;
  hint?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="border-t border-border/50 pt-4">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h2 className="text-sm font-semibold">{title}</h2>
        {action}
      </div>
      {hint ? <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p> : null}
      <div className="mt-2">{children}</div>
    </section>
  );
}

/** A shared-with principal as a removable tag: avatar, name, ✕. */
function AccessChip({
  label,
  busy,
  onRemove,
  children,
}: {
  label: string;
  busy: boolean;
  onRemove: () => void;
  children?: ReactNode;
}) {
  return (
    <span className="inline-flex h-9 items-center gap-1.5 rounded-full border border-border bg-card pl-1.5 pr-1 text-xs sm:h-7">
      {children}
      <span className="max-w-40 truncate">{label}</span>
      <button
        type="button"
        aria-label={`Remove ${label}`}
        disabled={busy}
        onClick={onRemove}
        className="flex h-6 w-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50 sm:h-5 sm:w-5"
      >
        {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <X className="h-3 w-3" />}
      </button>
    </span>
  );
}

function addChipTrigger(label: string) {
  return (
    <button
      type="button"
      aria-label={label}
      className="inline-flex h-9 items-center gap-1 rounded-full border border-dashed border-border px-3 text-xs text-muted-foreground transition-colors hover:border-foreground/40 hover:text-foreground sm:h-7"
    >
      <Plus className="h-3 w-3" /> {label}
    </button>
  );
}

export function VaultItemDetails({ itemId }: { itemId: string }) {
  useAssistDefinition(VAULT_ITEM_ASSIST_DEF, "page");
  const navigate = useNavigate();
  const gateway = useGateway();
  const { projects, selectedProjectId } = useProject();
  const api = useMemo(
    () => createVaultApi(gateway, { projectId: selectedProjectId }),
    [gateway, selectedProjectId],
  );
  const ref = useMemo(() => vaultRef(itemId), [itemId]);
  const projectNames = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );
  const [projectRead, setProjectRead] = useState(false);
  const [principalRead, setPrincipalRead] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const { data: agentsData } = useAgentsMonitor();
  const grantableAgents = useMemo(
    () => (agentsData?.agents ?? []).filter((agent) => !agent.sandbox),
    [agentsData],
  );

  const setPageSubtitle = useSetPageSubtitle(`/manage/vault/${itemId}`);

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

  const itemTitle = details.data?.item.metadata.title;
  useEffect(() => {
    if (itemTitle) setPageSubtitle(itemTitle);
  }, [itemTitle, setPageSubtitle]);

  async function grant(type: VaultPrincipalType, id: string | undefined, allowRead: boolean) {
    const actions: VaultAction[] = allowRead ? ["discover", "read"] : ["discover"];
    setBusy(`grant:${type}:${id ?? "all"}`);
    try {
      await api.grant(ref, type, actions, id);
      await details.refetch();
      toast.success(type === "project" ? "Shared with project" : "Shared");
    } catch (error) {
      toast.error(`Couldn't share the item: ${errorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  }

  async function revoke(grantId: string) {
    setBusy(`revoke:${grantId}`);
    try {
      await api.revoke(grantId);
      await details.refetch();
      toast.success("Access removed");
    } catch (error) {
      toast.error(`Couldn't remove access: ${errorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  }

  async function revokeBinding(bindingId: string) {
    setBusy(`binding:${bindingId}`);
    try {
      await api.revokeBinding(bindingId);
      await details.refetch();
      toast.success("Access removed");
    } catch (error) {
      toast.error(`Couldn't remove access: ${errorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  }

  async function decideRequest(requestId: string, decision: "approve" | "deny") {
    setBusy(`request:${requestId}:${decision}`);
    try {
      await api.decideRequest(requestId, decision);
      await details.refetch();
      toast.success(decision === "approve" ? "Access approved" : "Request denied");
    } catch (error) {
      toast.error(`Couldn't ${decision} the request: ${errorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  }

  async function revokeSession(sessionId: string) {
    setBusy(`session:${sessionId}`);
    try {
      await api.revokeSession(sessionId);
      await details.refetch();
      toast.success("Session ended");
    } catch (error) {
      toast.error(`Couldn't end the session: ${errorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  }

  if (details.isPending) {
    return (
      <div className="flex min-h-48 items-center justify-center text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin" aria-label="Loading vault item" />
      </div>
    );
  }

  if (details.error || !details.data) {
    return (
      <div className="space-y-3">
        <p className="text-sm font-semibold">Vault item unavailable</p>
        <p className="text-xs text-muted-foreground">
          {details.error ? errorMessage(details.error) : "The item could not be loaded."}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            className="h-11 px-3 text-xs sm:h-8"
            onClick={() => navigate("/manage/vault")}
          >
            <ArrowLeft /> Back to vault
          </Button>
          <Button size="sm" className="h-11 px-3 text-xs sm:h-8" onClick={() => void details.refetch()}>
            Try again
          </Button>
        </div>
      </div>
    );
  }

  const { item, grants, bindings, requests, sessions } = details.data;
  const ownerProject = item.projectId
    ? (projectNames.get(item.projectId) ?? item.projectId)
    : "No project";
  const canReadValue = item.metadata.kind === "secure-note";
  const pendingCount = requests.filter((request) => request.status === "pending").length;

  // The share chips are derived straight from the grants, so they always
  // reflect the real server state — including on first page load.
  const projectChipIds: string[] = [];
  const agentChipIds: string[] = [];
  let hasTrustedChip = false;
  for (const grantRecord of grants) {
    if (grantRecord.principalType === "project" && grantRecord.principalId) {
      if (!projectChipIds.includes(grantRecord.principalId)) projectChipIds.push(grantRecord.principalId);
    } else if (grantRecord.principalType === "agent" && grantRecord.principalId) {
      if (!agentChipIds.includes(grantRecord.principalId)) agentChipIds.push(grantRecord.principalId);
    } else if (grantRecord.principalType === "trusted-agents") {
      hasTrustedChip = true;
    }
  }
  // Grants not represented by a chip (main agent, integrations, operator).
  const otherGrants = grants.filter(
    (grantRecord) =>
      (!(grantRecord.principalType === "project" && grantRecord.principalId) &&
        !(grantRecord.principalType === "agent" && grantRecord.principalId) &&
        grantRecord.principalType !== "trusted-agents"),
  );

  async function removePrincipal(type: "project" | "agent" | "trusted-agents", id?: string) {
    const matching = grants.filter(
      (grantRecord) =>
        grantRecord.principalType === type && (type === "trusted-agents" || grantRecord.principalId === id),
    );
    if (matching.length === 0) return;
    setBusy(`chip:${type}:${id ?? "all"}`);
    try {
      await Promise.all(matching.map((grantRecord) => api.revoke(grantRecord.id)));
      await details.refetch();
      toast.success("Access removed");
    } catch (error) {
      toast.error(`Couldn't remove access: ${errorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  }

  function grantLabel(grantRecord: VaultGrant): string {
    if (grantRecord.principalType === "project" && grantRecord.principalId) {
      return `Project · ${projectNames.get(grantRecord.principalId) ?? grantRecord.principalId}`;
    }
    if (grantRecord.principalType === "trusted-agents") return "All trusted agents";
    if (grantRecord.principalType === "main-agent") return "Main agent";
    return `${grantRecord.principalType}${grantRecord.principalId ? ` · ${grantRecord.principalId}` : ""}`;
  }

  return (
    <div className="space-y-5">
      <div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-11 px-2.5 text-xs sm:h-8"
          onClick={() => navigate("/manage/vault")}
        >
          <ArrowLeft /> Back to vault
        </Button>
      </div>

      <section>
        <div className="flex items-start gap-3">
          <FileKey2 className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="break-words text-base font-semibold">{item.metadata.title}</h1>
              {item.status !== "active" && <Badge variant="idle">{item.status}</Badge>}
              {item.metadata.exposure === "legacy-exposed" && (
                <Badge variant="warn">Legacy (agent-readable)</Badge>
              )}
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              {item.metadata.description ?? "No description supplied."}
            </p>
            <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
              <div>
                <dt className="text-xs text-muted-foreground">Project</dt>
                <dd className="mt-0.5 break-words text-xs font-medium text-foreground">{ownerProject}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Created</dt>
                <dd className="mt-0.5 text-xs font-medium text-foreground">{formatDate(item.createdAt)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Updated</dt>
                <dd className="mt-0.5 text-xs font-medium text-foreground">{formatDate(item.updatedAt)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Reference</dt>
                <dd className="mt-0.5 break-all font-mono text-xs text-foreground">{item.ref.id}</dd>
              </div>
            </dl>
            {(item.metadata.tags.length > 0 || item.metadata.aliases.length > 0) && (
              <div className="mt-2 flex flex-wrap gap-1">
                {item.metadata.tags.map((tag) => (
                  <Badge key={`tag:${tag}`} variant="secondary">{tag}</Badge>
                ))}
                {item.metadata.aliases.map((alias) => (
                  <Badge key={`alias:${alias}`} variant="outline">{alias}</Badge>
                ))}
              </div>
            )}
            {item.metadata.exposure === "legacy-exposed" ? (
              <p className="mt-3 flex gap-2 text-xs text-amber-700 dark:text-amber-300">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>This item is stored in the vault, but an older copy (an environment variable or file) is still readable by older apps. Move and test those apps before removing the old copy.</span>
              </p>
            ) : (
              <p className="mt-3 text-xs text-muted-foreground">
                Agents can find this item by its name or description, but they never see the value. Using it needs your approval for an exact destination.
              </p>
            )}
          </div>
        </div>
      </section>

      <Section
        title="Legacy use requests"
        hint="Older versions created a separate approval for each command destination. New access requests and approvals are managed above."
        action={pendingCount > 0 ? <Badge variant="warn">{pendingCount} pending</Badge> : undefined}
      >
        {requests.length === 0 ? (
          <p className="py-1 text-xs text-muted-foreground">No requests for this item in the current project.</p>
        ) : (
          <div className="divide-y divide-border/40">
            {requests.map((request) => (
              <div key={request.id} className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-start sm:justify-between">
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
                  <p className="mt-0.5 break-words text-xs text-muted-foreground">{request.purpose}</p>
                  <div className="mt-0.5 break-all font-mono text-xs text-muted-foreground">
                    {policySummary(request.policy)}
                  </div>
                  <div className="mt-0.5 text-xs text-muted-foreground">
                    via {request.consumer} · requested {formatDate(request.createdAt)} · expires {formatDate(request.expiresAt)}
                  </div>
                </div>
                {request.status === "pending" && (
                  <div className="flex shrink-0 gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-11 px-2.5 text-xs sm:h-8"
                      disabled={busy !== null}
                      onClick={() => void decideRequest(request.id, "deny")}
                    >
                      {busy === `request:${request.id}:deny` ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <X className="h-3.5 w-3.5" />
                      )}
                      Deny
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      className="h-11 px-2.5 text-xs sm:h-8"
                      disabled={busy !== null}
                      onClick={() => void decideRequest(request.id, "approve")}
                    >
                      {busy === `request:${request.id}:approve` ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Check className="h-3.5 w-3.5" />
                      )}
                      Approve
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section
        title="Command bindings"
        hint="Temporary execution bindings created from durable access. Removing one ends that command path without removing the underlying grant."
      >
        {bindings.length === 0 ? (
          <p className="py-1 text-xs text-muted-foreground">Nothing approved yet.</p>
        ) : (
          <div className="divide-y divide-border/40">
            {bindings.map((binding) => {
              const inactive =
                binding.revokedAt !== undefined ||
                (binding.expiresAt !== undefined && binding.expiresAt <= Date.now());
              return (
                <div key={binding.id} className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="break-words text-sm font-medium">
                        {binding.principalId ?? binding.principalType}
                      </span>
                      <Badge variant={inactive ? "idle" : "done"}>
                        {inactive ? "inactive" : "active"}
                      </Badge>
                    </div>
                    <p className="mt-0.5 break-words text-xs text-muted-foreground">{binding.purpose}</p>
                    <div className="mt-0.5 break-all font-mono text-xs text-muted-foreground">
                      {policySummary(binding.policy)}
                    </div>
                    <div className="mt-0.5 text-xs text-muted-foreground">
                      via {binding.consumer} ·{" "}
                      {binding.projectId
                        ? (projectNames.get(binding.projectId) ?? binding.projectId)
                        : "all projects"}{" "}
                      · approved {formatDate(binding.createdAt)}
                    </div>
                  </div>
                  {!inactive && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-11 shrink-0 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive sm:h-8"
                      disabled={busy !== null}
                      onClick={() => void revokeBinding(binding.id)}
                    >
                      {busy === `binding:${binding.id}` ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                      Remove
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Section>

      {sessions.length > 0 && (
        <Section title="Active sessions">
          <div className="divide-y divide-border/40">
            {sessions.map((session) => (
              <div key={session.id} className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="break-words text-sm font-medium">
                    {session.agentId ?? session.principalId} · {session.consumer}
                  </div>
                  <div className="mt-0.5 text-xs text-muted-foreground">
                    Last used {formatDate(session.lastUsedAt)} · expires {formatDate(session.expiresAt)}
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-11 shrink-0 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive sm:h-8"
                  disabled={busy !== null}
                  onClick={() => void revokeSession(session.id)}
                >
                  {busy === `session:${session.id}` ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                  End session
                </Button>
              </div>
            ))}
          </div>
        </Section>
      )}

      <Section
        title="Share"
        hint="Projects and agents listed here can find and use this item. Owners can also change sharing inside the item's project."
      >
        <div className="space-y-3">
          <div>
            <p className="text-xs font-medium text-foreground">Projects</p>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              {projectChipIds.map((id) => {
                const project = projects.find((candidate) => candidate.id === id);
                const name = project?.name ?? id;
                return (
                  <AccessChip
                    key={id}
                    label={name}
                    busy={busy === `chip:project:${id}`}
                    onRemove={() => void removePrincipal("project", id)}
                  >
                    <ProjectAvatar
                      project={project ?? { id, name, avatar: { kind: "default" } }}
                      size="sm"
                    />
                  </AccessChip>
                );
              })}
              {busy?.startsWith("grant:project:") ? (
                <span className="inline-flex h-9 items-center gap-1.5 text-xs text-muted-foreground sm:h-7" role="status">
                  <Loader2 className="h-3 w-3 animate-spin" /> Sharing…
                </span>
              ) : null}
              <ProjectPicker
                projects={projects}
                onChange={(id) => void grant("project", id, projectRead)}
                excludeIds={projectChipIds}
                disabled={busy !== null}
                trigger={addChipTrigger("Add project")}
              />
            </div>
            {canReadValue && (
              <label className="mt-2 flex min-h-8 items-center gap-2 text-xs text-muted-foreground">
                <Checkbox
                  checked={projectRead}
                  onCheckedChange={(checked) => setProjectRead(checked === true)}
                />
                New projects can also read this secure note.
              </label>
            )}
          </div>
          <div>
            <p className="text-xs font-medium text-foreground">Agents</p>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              {hasTrustedChip ? (
                <AccessChip
                  label="All trusted agents"
                  busy={busy === "chip:trusted-agents:all"}
                  onRemove={() => void removePrincipal("trusted-agents")}
                >
                  <span className="flex h-4 w-4 items-center justify-center rounded-full bg-muted text-muted-foreground">
                    <Users className="h-2.5 w-2.5" aria-hidden="true" />
                  </span>
                </AccessChip>
              ) : null}
              {agentChipIds.map((id) => {
                const agent = (agentsData?.agents ?? []).find((candidate) => candidate.id === id);
                const name = agent?.name || id;
                const avatarSource = agent ?? { id, name };
                return (
                  <AccessChip
                    key={id}
                    label={name}
                    busy={busy === `chip:agent:${id}`}
                    onRemove={() => void removePrincipal("agent", id)}
                  >
                    <img
                      src={getAgentAvatarUrl(avatarSource)}
                      onError={handleAvatarError(avatarSource)}
                      alt=""
                      className="h-4 w-4 rounded-full object-cover"
                    />
                  </AccessChip>
                );
              })}
              {busy?.startsWith("grant:agent:") || busy?.startsWith("grant:trusted-agents:") ? (
                <span className="inline-flex h-9 items-center gap-1.5 text-xs text-muted-foreground sm:h-7" role="status">
                  <Loader2 className="h-3 w-3 animate-spin" /> Sharing…
                </span>
              ) : null}
              <AgentPicker
                agents={grantableAgents}
                onChange={(value) =>
                  void grant(
                    value === AGENT_PICKER_ALL_TRUSTED ? "trusted-agents" : "agent",
                    value === AGENT_PICKER_ALL_TRUSTED ? undefined : value,
                    principalRead,
                  )
                }
                includeAllTrusted
                excludeIds={[...agentChipIds, ...(hasTrustedChip ? [AGENT_PICKER_ALL_TRUSTED] : [])]}
                disabled={busy !== null}
                trigger={addChipTrigger("Add agent")}
              />
            </div>
            {canReadValue && (
              <label className="mt-2 flex min-h-8 items-center gap-2 text-xs text-muted-foreground">
                <Checkbox
                  checked={principalRead}
                  onCheckedChange={(checked) => setPrincipalRead(checked === true)}
                />
                New agents can also read this secure note.
              </label>
            )}
          </div>
        </div>
      </Section>

      {otherGrants.length > 0 && (
        <Section
          title="Other access"
          hint="Integration, ownership and other explicit grants that are not shown in the project and agent pickers above."
        >
          <div className="divide-y divide-border/40">
            {otherGrants.map((grantRecord) => (
              <div key={grantRecord.id} className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="break-words text-sm font-medium">{grantLabel(grantRecord)}</div>
                  <div className="mt-0.5 text-xs text-muted-foreground">
                    {accessSummary(grantRecord)} · added {formatDate(grantRecord.createdAt)}
                    {grantRecord.expiresAt ? ` · expires ${formatDate(grantRecord.expiresAt)}` : ""}
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-11 shrink-0 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive sm:h-8"
                  disabled={busy !== null}
                  onClick={() => void revoke(grantRecord.id)}
                >
                  {busy === `revoke:${grantRecord.id}` ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                  Remove
                </Button>
              </div>
            ))}
          </div>
        </Section>
      )}
    </div>
  );
}
