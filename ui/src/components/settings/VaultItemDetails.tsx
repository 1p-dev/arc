import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  FileKey2,
  KeyRound,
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
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  AccessRequestsPanel,
  GrantHistoryPanel,
  PendingBadge,
  useAccessRequests,
  useTabNavigate,
} from "@/components/settings/VaultAccessPanels";
import { useProject } from "@/contexts/ProjectContext";
import { useSetPageSubtitle } from "@/contexts/PageSubtitleContext";
import { useGateway } from "@/gateway/hooks";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { cn } from "@/lib/utils";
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
import { useAssistDefinitions } from "@/site-assist/SiteAssistContext";

const VAULT_ITEM_ASSIST_DEFS = [
  defineAssist({
    id: "manage-vault-item-overview",
    title: "Vault item: Overview",
    coverage: {
      level: "partial",
      notes:
        "The assistant can explain safe metadata and grants. Sharing changes, value replacement and deletion require deliberate operator action, and the stored value is never revealed.",
    },
    summary:
      "Overview shows one secure item's safe metadata, project ownership, sharing and approved access. Sharing lets " +
      "a project or trusted agent find the item; using or reading its value still needs the matching grant. Stored " +
      "values are never shown.",
    skills: ["ui-vault"],
    panel: {
      title: "Vault item access",
      placeholder: "Ask about this item or its access…",
    },
    prompts: [
      {
        id: "vault-item-access",
        label: "Who can use this item?",
        prompt: "Explain who and what can currently find, use or read this vault item.",
      },
      {
        id: "vault-item-share",
        label: "Share this item",
        prompt: "Help me choose the right project or agents to share this item with.",
        mode: "draft",
      },
    ],
  }),
  defineAssist({
    id: "manage-vault-item-requests",
    title: "Vault item: Requests",
    coverage: {
      level: "partial",
      notes: "The assistant can explain each request; approving or denying it is an operator decision on the page.",
    },
    summary:
      "Requests shows pending sharing decisions for this secure item. A highlighted request can be opened directly " +
      "from a notification, then approved or denied in place.",
    skills: ["ui-vault"],
    prompts: [
      {
        id: "vault-item-review-request",
        label: "Explain this request",
        mode: "draft",
        prompt: "Explain this vault request and what approving or denying it would change: ",
      },
    ],
  }),
  defineAssist({
    id: "manage-vault-item-activity",
    title: "Vault item: Activity",
    coverage: { level: "info" },
    summary:
      "Activity shows this secure item's append-only sharing history and redacted audit records. It records access " +
      "and decisions without storing secret values in the log.",
    skills: ["ui-vault"],
  }),
] as const;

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
  if (grant.effect === "deny") return "Blocked";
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
  className,
  children,
}: {
  title: ReactNode;
  hint?: string;
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={cn("border-t border-border/50 pt-4", className)}>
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
    <span className="inline-flex h-9 animate-in fade-in-0 zoom-in-95 items-center gap-2 rounded-full border border-border bg-card pl-2 pr-1.5 text-sm transition-all duration-200 hover:border-brand-icon/40 hover:shadow-[0_4px_18px_-6px_hsl(var(--brand-icon)/0.18)] motion-reduce:animate-none">
      {children}
      <span className="max-w-48 truncate">{label}</span>
      <button
        type="button"
        aria-label={`Remove ${label}`}
        disabled={busy}
        onClick={onRemove}
        className="flex h-6 w-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
      >
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
      </button>
    </span>
  );
}

function addChipTrigger(label: string) {
  return (
    <button
      type="button"
      aria-label={label}
      className="inline-flex h-9 items-center gap-1.5 rounded-full border border-dashed border-border px-3 text-sm text-muted-foreground transition-colors hover:border-foreground/40 hover:text-foreground"
    >
      <Plus className="h-3.5 w-3.5" /> {label}
    </button>
  );
}

type ShareChip = {
  type: "project" | "agent" | "trusted-agents";
  id?: string;
  projectId?: string;
};

export function VaultItemDetails({
  itemId,
  tab,
}: {
  itemId: string;
  tab: "overview" | "requests" | "activity";
}) {
  useAssistDefinitions(VAULT_ITEM_ASSIST_DEFS, `manage-vault-item-${tab}`, "tab");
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
  const [agentScope, setAgentScope] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const { data: agentsData } = useAgentsMonitor();
  const grantableAgents = useMemo(
    () => (agentsData?.agents ?? []).filter((agent) => !agent.sandbox),
    [agentsData],
  );
  const [searchParams] = useSearchParams();
  const highlightRequestId = searchParams.get("request");
  const setTab = useTabNavigate(`/manage/vault/${itemId}`, "overview");
  const access = useAccessRequests({ ref, highlightId: highlightRequestId });

  const setPageSubtitle = useSetPageSubtitle(`/manage/vault/${itemId}`);

  const details = useQuery({
    queryKey: ["vault", "item", itemId, selectedProjectId],
    queryFn: async () => {
      const [item, grants, bindings, sessions] = await Promise.all([
        api.item(ref),
        api.grants(ref),
        api.bindings(ref),
        api.sessions(),
      ]);
      return {
        item,
        grants,
        bindings,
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

  async function grant(type: VaultPrincipalType, id: string | undefined, allowRead: boolean, scopeProjectId?: string) {
    const actions: VaultAction[] = allowRead ? ["discover", "read"] : ["discover"];
    setBusy(`grant:${type}:${id ?? "all"}`);
    try {
      await api.grant(ref, type, actions, id, scopeProjectId ? { projectId: scopeProjectId } : {});
      await details.refetch();
      toast.success(
        type === "project"
          ? "Shared with project"
          : scopeProjectId === "all"
            ? "Shared in all projects"
            : scopeProjectId
              ? `Shared in ${projectNames.get(scopeProjectId) ?? scopeProjectId}`
              : "Shared",
      );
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

  async function changeAccessMode(operatorManaged: boolean) {
    setBusy("access-mode");
    try {
      await api.setAccessMode(ref, operatorManaged ? "operator-managed" : "owner-managed");
      await details.refetch();
      toast.success(operatorManaged ? "Only operators can share now" : "Project owners can share now");
    } catch (error) {
      toast.error(`Couldn't change the sharing setting: ${errorMessage(error)}`);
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
            className="h-9 px-3 text-xs sm:h-8"
            onClick={() => navigate("/manage/vault/items")}
          >
            <ArrowLeft /> Back to vault
          </Button>
          <Button size="sm" className="h-9 px-3 text-xs sm:h-8" onClick={() => void details.refetch()}>
            Try again
          </Button>
        </div>
      </div>
    );
  }

  const { item, grants, bindings, sessions } = details.data;
  const ownerProject = item.projectId
    ? (projectNames.get(item.projectId) ?? item.projectId)
    : "No project";
  const canReadValue = item.metadata.kind === "secure-note";

  // The share chips are derived straight from allow-grants, so they always
  // reflect the real server state — including on first page load. Deny grants
  // (blocked principals) show in Other access instead.
  const chips: ShareChip[] = [];
  for (const grantRecord of grants) {
    if (grantRecord.effect !== "allow") continue;
    if (grantRecord.principalType === "project" && grantRecord.principalId) {
      if (!chips.some((chip) => chip.type === "project" && chip.id === grantRecord.principalId)) {
        chips.push({ type: "project", id: grantRecord.principalId });
      }
    } else if (grantRecord.principalType === "agent" && grantRecord.principalId) {
      if (!chips.some((chip) => chip.type === "agent" && chip.id === grantRecord.principalId && chip.projectId === grantRecord.projectId)) {
        chips.push({ type: "agent", id: grantRecord.principalId, projectId: grantRecord.projectId });
      }
    } else if (grantRecord.principalType === "trusted-agents") {
      if (!chips.some((chip) => chip.type === "trusted-agents")) chips.push({ type: "trusted-agents" });
    }
  }
  const projectChips = chips.filter((chip) => chip.type === "project");
  const agentChips = chips.filter((chip) => chip.type === "agent");
  const hasTrustedChip = chips.some((chip) => chip.type === "trusted-agents");
  // Scope for newly added agents: defaults to the item's home project, but an
  // operator can share an agent into any project — or every project ("all").
  const scopeProjectId = agentScope === "all" ? "all" : (agentScope ?? item.projectId ?? selectedProjectId);
  // Agent chips are grouped by their scope project (home project first, then
  // alphabetical) instead of repeating "agent in project" on every chip.
  const unscopedAgentChips = agentChips.filter((chip) => !chip.projectId);
  const scopedAgentGroups: { projectId: string; chips: ShareChip[] }[] = [];
  for (const chip of agentChips) {
    if (!chip.projectId) continue;
    let group = scopedAgentGroups.find((candidate) => candidate.projectId === chip.projectId);
    if (!group) {
      group = { projectId: chip.projectId, chips: [] };
      scopedAgentGroups.push(group);
    }
    group.chips.push(chip);
  }
  scopedAgentGroups.sort((a, b) => {
    if (a.projectId === item.projectId) return -1;
    if (b.projectId === item.projectId) return 1;
    const aName = projectNames.get(a.projectId) ?? a.projectId;
    const bName = projectNames.get(b.projectId) ?? b.projectId;
    return aName.localeCompare(bName);
  });
  // Grants not represented by a chip: blocked principals and system actors
  // (main agent, integrations, operator).
  const otherGrants = grants.filter(
    (grantRecord) =>
      grantRecord.effect === "deny" ||
      (!(grantRecord.principalType === "project" && grantRecord.principalId) &&
        !(grantRecord.principalType === "agent" && grantRecord.principalId) &&
        grantRecord.principalType !== "trusted-agents"),
  );

  async function removePrincipal(chip: ShareChip) {
    const matching = grants.filter(
      (grantRecord) =>
        grantRecord.effect === "allow" &&
        grantRecord.principalType === chip.type &&
        (chip.type === "trusted-agents" || grantRecord.principalId === chip.id) &&
        (chip.type !== "agent" || grantRecord.projectId === chip.projectId),
    );
    if (matching.length === 0) return;
    setBusy(`chip:${chip.type}:${chip.id ?? "all"}:${chip.projectId ?? ""}`);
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

  function renderAgentChip(chip: ShareChip) {
    const agent = (agentsData?.agents ?? []).find((candidate) => candidate.id === chip.id);
    const name = agent?.name || chip.id || "";
    const avatarSource = agent ?? { id: chip.id ?? "", name };
    return (
      <AccessChip
        key={`${chip.id}:${chip.projectId ?? ""}`}
        label={name}
        busy={busy === `chip:agent:${chip.id}:${chip.projectId ?? ""}`}
        onRemove={() => void removePrincipal(chip)}
      >
        <img
          src={getAgentAvatarUrl(avatarSource)}
          onError={handleAvatarError(avatarSource)}
          alt=""
          className="h-5 w-5 rounded-full object-cover"
        />
      </AccessChip>
    );
  }

  function grantLabel(grantRecord: VaultGrant): string {
    if (grantRecord.principalType === "project" && grantRecord.principalId) {
      return `Project · ${projectNames.get(grantRecord.principalId) ?? grantRecord.principalId}`;
    }
    if (grantRecord.principalType === "trusted-agents") return "All trusted agents";
    if (grantRecord.principalType === "main-agent") return "Main agent";
    const base = `${grantRecord.principalType}${grantRecord.principalId ? ` · ${grantRecord.principalId}` : ""}`;
    return grantRecord.projectId
      ? `${base} in ${projectNames.get(grantRecord.projectId) ?? grantRecord.projectId}`
      : base;
  }

  return (
    <div
      className="space-y-5"
      data-assist-surface={`Vault item > ${{ overview: "Overview", requests: "Requests", activity: "Activity" }[tab]}`}
    >
      <div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-9 px-2.5 text-xs sm:h-8"
          onClick={() => navigate("/manage/vault/items")}
        >
          <ArrowLeft /> Back to vault
        </Button>
      </div>

      <section>
        <div className="flex flex-wrap items-center gap-2">
          {item.metadata.exposure === "legacy-exposed" ? (
            <FileKey2 className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <KeyRound
              className="h-5 w-5 shrink-0 text-yellow-500 dark:text-yellow-400"
              aria-label="Stored natively in the vault"
              role="img"
            />
          )}
          <h1 className="break-words text-lg font-semibold">{item.metadata.title}</h1>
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
            <dd className="mt-0.5 font-mono text-xs text-foreground" title={item.ref.id}>{item.ref.id.slice(0, 8)}</dd>
          </div>
        </dl>
        {(item.metadata.tags.length > 0 || item.metadata.aliases.length > 0) && (
          <div className="mt-2 flex flex-wrap gap-1">
            {item.metadata.tags.map((tag) => (
              <button
                key={`tag:${tag}`}
                type="button"
                title={`Search for ${tag}`}
                onClick={() => navigate(`/manage/vault/items?query=${encodeURIComponent(tag)}`)}
                className="rounded-full transition-shadow hover:ring-1 hover:ring-brand-icon/50"
              >
                <Badge variant="secondary">{tag}</Badge>
              </button>
            ))}
            {item.metadata.aliases.map((alias) => (
              <button
                key={`alias:${alias}`}
                type="button"
                title={`Search for ${alias}`}
                onClick={() => navigate(`/manage/vault/items?query=${encodeURIComponent(alias)}`)}
                className="rounded-full transition-shadow hover:ring-1 hover:ring-brand-icon/50"
              >
                <Badge variant="outline">{alias}</Badge>
              </button>
            ))}
          </div>
        )}
        {item.metadata.exposure === "legacy-exposed" && (
          <p className="mt-3 flex gap-2 text-xs text-amber-700 dark:text-amber-300">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>This item is stored in the vault, but an older copy (an environment variable or file) is still readable by older apps. Move and test those apps before removing the old copy.</span>
          </p>
        )}
      </section>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList variant="underline" aria-label="Vault item sections">
          <TabsTrigger value="overview" variant="underline">Overview</TabsTrigger>
          <TabsTrigger value="requests" variant="underline">
            Requests
            <PendingBadge count={access.requests.length} />
          </TabsTrigger>
          <TabsTrigger value="activity" variant="underline">Activity</TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="space-y-5">
          <Section
            title="Share"
            hint="Projects and agents that can find this item. Using the value still needs an approved access entry below."
            className="border-t-0 pt-0"
            action={
              <label className="flex min-h-8 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <Switch
                  checked={item.accessMode === "operator-managed"}
                  disabled={busy === "access-mode"}
                  onCheckedChange={(checked) => void changeAccessMode(checked)}
                  aria-label="Only operators can share this item"
                />
                Only operators can share
              </label>
            }
          >
            <div className="mt-3 space-y-4 border-t border-border/40 pt-4">
              <div>
                <p className="text-xs font-medium text-foreground">Projects</p>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  {projectChips.map((chip) => {
                    const project = projects.find((candidate) => candidate.id === chip.id);
                    const name = project?.name ?? chip.id ?? "";
                    return (
                      <AccessChip
                        key={chip.id}
                        label={name}
                        busy={busy === `chip:project:${chip.id}:`}
                        onRemove={() => void removePrincipal(chip)}
                      >
                        <ProjectAvatar
                          project={project ?? { id: chip.id ?? "", name, avatar: { kind: "default" } }}
                          size="md"
                        />
                      </AccessChip>
                    );
                  })}
                  {busy?.startsWith("grant:project:") ? (
                    <span className="inline-flex h-9 items-center gap-1.5 text-xs text-muted-foreground" role="status">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> Sharing…
                    </span>
                  ) : null}
                  <ProjectPicker
                    projects={projects}
                    onChange={(id) => void grant("project", id, projectRead)}
                    excludeIds={projectChips.map((chip) => chip.id ?? "")}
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
                <div className="mt-1.5 space-y-2">
                  {hasTrustedChip || unscopedAgentChips.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="flex items-center gap-1.5 text-xs text-muted-foreground sm:w-32 sm:shrink-0">
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                          <Users className="h-3 w-3" aria-hidden="true" />
                        </span>
                        Anywhere
                      </span>
                      {hasTrustedChip ? (
                        <AccessChip
                          label="All trusted agents"
                          busy={busy === "chip:trusted-agents:all:"}
                          onRemove={() => void removePrincipal({ type: "trusted-agents" })}
                        >
                          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-muted text-muted-foreground">
                            <Users className="h-3 w-3" aria-hidden="true" />
                          </span>
                        </AccessChip>
                      ) : null}
                      {unscopedAgentChips.map((chip) => renderAgentChip(chip))}
                    </div>
                  ) : null}
                  {scopedAgentGroups.map((group) => {
                    const project = projects.find((candidate) => candidate.id === group.projectId);
                    const name = project?.name ?? group.projectId;
                    return (
                      <div key={group.projectId} className="flex flex-wrap items-center gap-1.5">
                        <span className="flex items-center gap-1.5 text-xs text-muted-foreground sm:w-32 sm:shrink-0">
                          <ProjectAvatar
                            project={project ?? { id: group.projectId, name, avatar: { kind: "default" } }}
                            size="md"
                          />
                          <span className="truncate">{name}</span>
                        </span>
                        {group.chips.map((chip) => renderAgentChip(chip))}
                      </div>
                    );
                  })}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {busy?.startsWith("grant:agent:") || busy?.startsWith("grant:trusted-agents:") ? (
                      <span className="inline-flex h-9 items-center gap-1.5 text-xs text-muted-foreground" role="status">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Sharing…
                      </span>
                    ) : null}
                    <AgentPicker
                      agents={grantableAgents}
                      onChange={(value) =>
                        void grant(
                          value === AGENT_PICKER_ALL_TRUSTED ? "trusted-agents" : "agent",
                          value === AGENT_PICKER_ALL_TRUSTED ? undefined : value,
                          principalRead,
                          value === AGENT_PICKER_ALL_TRUSTED ? undefined : scopeProjectId,
                        )
                      }
                      includeAllTrusted
                      excludeIds={[
                        ...agentChips
                          .filter((chip) =>
                            scopeProjectId === "all"
                              ? !chip.projectId
                              : (chip.projectId ?? item.projectId) === scopeProjectId,
                          )
                          .map((chip) => chip.id ?? ""),
                        ...(hasTrustedChip ? [AGENT_PICKER_ALL_TRUSTED] : []),
                      ]}
                      disabled={busy !== null}
                      trigger={addChipTrigger("Add agent")}
                    />
                    <ProjectPicker
                      projects={projects}
                      value={scopeProjectId}
                      onChange={(id) =>
                        setAgentScope(
                          id === "all" ? "all" : id === (item.projectId ?? selectedProjectId) ? undefined : id,
                        )
                      }
                      specialOption={{ value: "all", label: "All projects", hint: "Including projects created later" }}
                      disabled={busy !== null}
                      trigger={
                        <button
                          type="button"
                          aria-label="Project scope for newly added agents"
                          className="inline-flex h-9 items-center gap-1 rounded-full px-2 text-xs text-muted-foreground transition-colors hover:text-foreground"
                        >
                          in <span className="font-medium text-foreground">{agentScope === "all" ? "all projects" : (projectNames.get(scopeProjectId) ?? scopeProjectId)}</span>
                          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      }
                    />
                  </div>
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

          <div className={otherGrants.length > 0 ? "grid gap-5 lg:grid-cols-2" : undefined}>
            <Section
              title="Approved access"
              hint="These can use the item without asking again, until removed or they expire."
              className="min-w-0"
            >
              {bindings.length === 0 ? (
                <p className="py-1 text-sm text-muted-foreground">Nothing approved yet.</p>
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
                            className="h-9 shrink-0 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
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

            {otherGrants.length > 0 && (
              <Section
                title="Other access"
                hint="Blocked principals and access granted outside project and agent sharing."
                className="min-w-0"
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
                        className="h-9 shrink-0 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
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
                      className="h-9 shrink-0 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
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
        </TabsContent>

        <TabsContent value="requests" className="space-y-3">
          <p className="text-xs text-muted-foreground">Sharing changes for this item waiting for an operator's decision.</p>
          <AccessRequestsPanel
            requests={access.requests}
            isPending={access.isPending}
            busyId={access.busyId}
            onDecide={(requestId, decision) => void access.decide(requestId, decision)}
            highlightId={highlightRequestId}
          />
        </TabsContent>

        <TabsContent value="activity">
          <GrantHistoryPanel ref={ref} limit={100} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
