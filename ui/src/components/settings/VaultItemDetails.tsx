import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import {
  AccessRequestsPanel,
  GrantHistoryPanel,
  PendingBadge,
  SettledRequestNotice,
  VaultPrincipalIdentity,
  resolveVaultPrincipal,
  useAccessRequests,
  useTabNavigate,
  vaultActionList,
  type VaultPrincipalDirectory,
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
import { Notice, NoticeText } from "@/components/ui/notice";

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
      "Overview shows one secure item's safe metadata, project ownership, current grants and connected uses. A share " +
      "grant lets its recipient find and use the item; secure-note read access is separate. Stored values are never shown.",
    skills: ["ui-vault"],
    panel: {
      autoOpen: true,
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
      "Requests shows pending sharing decisions for this secure item. Review the exact item, authenticated requester, " +
      "recipient, scope and rights before approving, or deny the request.",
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
      "Activity shows this secure item's append-only sharing history, including exact principals, scopes, rights and " +
      "whether a recorded grant is still active. Secret values are never stored in the log.",
    skills: ["ui-vault"],
  }),
] as const;

function vaultRef(id: string): VaultRef {
  return { source: "vault", provider: "player-one", id };
}

function formatDate(value?: number): string {
  if (!value) return "Never";
  return new Date(value).toLocaleString();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
    <span className="inline-flex min-h-11 animate-in fade-in-0 zoom-in-95 items-center gap-2 rounded-full border border-border bg-card pl-2 pr-1.5 text-sm transition-all duration-200 hover:border-brand-icon/40 hover:shadow-[0_4px_18px_-6px_hsl(var(--brand-icon)/0.18)] motion-reduce:animate-none sm:min-h-9">
      {children}
      <span className="max-w-48 truncate">{label}</span>
      <button
        type="button"
        aria-label={`Remove ${label}`}
        disabled={busy}
        onClick={onRemove}
        className="flex h-11 w-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50 sm:h-6 sm:w-6"
      >
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <X className="h-3.5 w-3.5" aria-hidden="true" />}
      </button>
    </span>
  );
}

function addChipTrigger(label: string) {
  return (
    <button
      type="button"
      aria-label={label}
      className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-dashed border-border px-3 text-sm text-muted-foreground transition-colors hover:border-foreground/40 hover:text-foreground sm:min-h-9"
    >
      <Plus className="h-3.5 w-3.5" aria-hidden="true" /> {label}
    </button>
  );
}

type ShareChip = {
  type: "project" | "agent" | "trusted-agents";
  id?: string;
  projectId?: string;
};

type GrantRevokeTarget = {
  grants: VaultGrant[];
  label: string;
  kind: "access" | "block";
};

export function VaultItemDetails({
  itemId,
  tab,
  onPendingCount,
}: {
  itemId: string;
  tab: "overview" | "requests" | "activity";
  /** Reports the pending-request count so the page can badge its Requests tab. */
  onPendingCount?: (count: number) => void;
}) {
  useAssistDefinitions(VAULT_ITEM_ASSIST_DEFS, `manage-vault-item-${tab}`, "tab");
  const navigate = useNavigate();
  const gateway = useGateway();
  const { projects, loading: projectsLoading, selectedProjectId } = useProject();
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
  const [revokeTarget, setRevokeTarget] = useState<GrantRevokeTarget | null>(null);
  const currentAccessRef = useRef<HTMLDivElement>(null);
  const { data: agentsData, loading: agentsLoading } = useAgentsMonitor();
  const grantableAgents = useMemo(
    () => (agentsData?.agents ?? []).filter((agent) => !agent.sandbox),
    [agentsData],
  );
  const [searchParams] = useSearchParams();
  const highlightRequestId = searchParams.get("request");
  const highlightGrantId = searchParams.get("grant");
  const principalDirectory = useMemo<VaultPrincipalDirectory>(
    () => ({
      agents: agentsData?.agents ?? [],
      projects,
      agentsReady: agentsData !== null && !agentsLoading,
      projectsReady: !projectsLoading,
    }),
    [agentsData, agentsLoading, projects, projectsLoading],
  );
  const setTab = useTabNavigate(`/admin/vault/${itemId}`, "overview");
  const access = useAccessRequests({ ref, highlightId: highlightRequestId });
  // The page draws the tab strip, so it needs this count for the Requests badge.
  const pendingCount = access.requests.length;
  useEffect(() => {
    onPendingCount?.(pendingCount);
  }, [onPendingCount, pendingCount]);

  const setPageSubtitle = useSetPageSubtitle(`/admin/vault/${itemId}`);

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

  useEffect(() => {
    if (!highlightGrantId || !details.data) return;
    const frame = window.requestAnimationFrame(() => {
      const row = document.getElementById(`vault-grant-${highlightGrantId}`);
      row?.scrollIntoView?.({ block: "center" });
      row?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [details.data, highlightGrantId]);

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

  async function revokeGrants(target: GrantRevokeTarget) {
    setBusy(`revoke:${target.grants.map((grantRecord) => grantRecord.id).join(",")}`);
    try {
      await Promise.all(target.grants.map((grantRecord) => api.revoke(grantRecord.id)));
      await details.refetch();
      setRevokeTarget(null);
      toast.success(target.kind === "block" ? "Block removed" : "Access removed");
      window.requestAnimationFrame(() => currentAccessRef.current?.focus());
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
      toast.success("Connected use removed");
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
            onClick={() => navigate("/admin/vault/items")}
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

  // The share chips are quick controls derived from allow-grants. The Current
  // access rows below remain the authoritative, exact grant view.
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
  function requestRemovePrincipal(chip: ShareChip) {
    const matching = grants.filter(
      (grantRecord) =>
        grantRecord.effect === "allow" &&
        grantRecord.principalType === chip.type &&
        (chip.type === "trusted-agents" || grantRecord.principalId === chip.id) &&
        (chip.type !== "agent" || grantRecord.projectId === chip.projectId),
    );
    if (matching.length === 0) return;
    const agent = (agentsData?.agents ?? []).find((candidate) => candidate.id === chip.id);
    const project = projects.find((candidate) => candidate.id === chip.id);
    setRevokeTarget({
      grants: matching,
      label:
        chip.type === "trusted-agents"
          ? "All trusted agents"
          : agent?.name || project?.name || chip.id || chip.type,
      kind: "access",
    });
  }

  function renderAgentChip(chip: ShareChip) {
    const agent = (agentsData?.agents ?? []).find((candidate) => candidate.id === chip.id);
    const name = agent?.name || chip.id || "";
    const avatarSource = agent ?? { id: chip.id ?? "", name };
    return (
      <AccessChip
        key={`${chip.id}:${chip.projectId ?? ""}`}
        label={name}
        busy={busy?.startsWith("revoke:") === true && revokeTarget?.grants.some((grantRecord) => grantRecord.principalId === chip.id) === true}
        onRemove={() => requestRemovePrincipal(chip)}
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
          onClick={() => navigate("/admin/vault/items")}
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
                onClick={() => navigate(`/admin/vault/items?query=${encodeURIComponent(tag)}`)}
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
                onClick={() => navigate(`/admin/vault/items?query=${encodeURIComponent(alias)}`)}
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

      <Tabs value={tab}>

        <TabsContent value="overview" className="space-y-5">
          <Section
            title="Share"
            hint="Projects and agents shared here can find and use this item. Secure notes can optionally also be read."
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
                        busy={busy?.startsWith("revoke:") === true && revokeTarget?.grants.some((grantRecord) => grantRecord.principalId === chip.id) === true}
                        onRemove={() => requestRemovePrincipal(chip)}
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
                          busy={busy?.startsWith("revoke:") === true && revokeTarget?.grants.some((grantRecord) => grantRecord.principalType === "trusted-agents") === true}
                          onRemove={() => requestRemovePrincipal({ type: "trusted-agents" })}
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

          <div ref={currentAccessRef} tabIndex={-1} className="outline-none">
            <Section
              title="Current access"
              hint="Every active grant, with its exact principal, scope and rights. Remove access here."
              className="min-w-0"
            >
              {highlightGrantId && !grants.some((grantRecord) => grantRecord.id === highlightGrantId) ? (
                <Notice className="mb-2" role="status">
                  <NoticeText>
                    Grant <code className="break-all font-mono" translate="no">{highlightGrantId}</code> is no longer
                    active. Its removal remains in Activity.
                  </NoticeText>
                </Notice>
              ) : null}
              {grants.length === 0 ? (
                <p className="py-1 text-sm text-muted-foreground">No current grants.</p>
              ) : (
                <div className="divide-y divide-border/40">
                  {grants.map((grantRecord) => {
                    const principal = resolveVaultPrincipal(
                      {
                        principalType: grantRecord.principalType,
                        principalId: grantRecord.principalId,
                        projectId: grantRecord.projectId,
                      },
                      principalDirectory,
                    );
                    const creator = resolveVaultPrincipal(grantRecord.createdBy, principalDirectory);
                    const expired = grantRecord.expiresAt !== undefined && grantRecord.expiresAt <= Date.now();
                    const highlighted = grantRecord.id === highlightGrantId;
                    return (
                      <div
                        id={`vault-grant-${grantRecord.id}`}
                        key={grantRecord.id}
                        tabIndex={highlighted ? -1 : undefined}
                        aria-current={highlighted ? "true" : undefined}
                        data-highlighted={highlighted ? "true" : undefined}
                        className={cn(
                          "flex flex-col gap-3 py-3 sm:flex-row sm:items-start sm:justify-between",
                          highlighted && "rounded-md bg-amber-500/10 px-3",
                        )}
                      >
                        <div className="min-w-0 space-y-2">
                          <div className="flex flex-wrap items-start gap-2">
                            <VaultPrincipalIdentity resolution={principal} />
                            <Badge variant={expired ? "idle" : grantRecord.effect === "deny" ? "warn" : "done"}>
                              {expired ? "Expired" : grantRecord.effect === "deny" ? "Blocked" : "Active"}
                            </Badge>
                          </div>
                          <p className="text-xs text-muted-foreground">
                            <span className="font-medium text-foreground">
                              {grantRecord.effect === "deny" ? "Blocked rights:" : "Rights:"}
                            </span>{" "}
                            {vaultActionList(grantRecord.actions)}
                          </p>
                          <div className="text-xs text-muted-foreground">
                            <span className="font-medium text-foreground">Granted by:</span>{" "}
                            {creator.displayName}{" "}
                            <code className="break-all font-mono" translate="no">{creator.exactId}</code>
                            <span> · {formatDate(grantRecord.createdAt)}</span>
                            {grantRecord.expiresAt ? <span> · expires {formatDate(grantRecord.expiresAt)}</span> : null}
                          </div>
                          <code className="block break-all font-mono text-xs text-muted-foreground" translate="no">
                            grant:{grantRecord.id}
                          </code>
                        </div>
                        {!expired ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="min-h-11 shrink-0 px-3 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive sm:min-h-9"
                            disabled={busy !== null}
                            onClick={() =>
                              setRevokeTarget({
                                grants: [grantRecord],
                                label: principal.displayName,
                                kind: grantRecord.effect === "deny" ? "block" : "access",
                              })
                            }
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            {grantRecord.effect === "deny" ? "Remove block" : "Remove access"}
                          </Button>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </Section>
          </div>

          <Section
            title="Connected uses"
            hint="Automatic ways this item is being used. Disconnecting one does not remove its underlying grant."
            className="min-w-0"
          >
            {bindings.length === 0 ? (
              <p className="py-1 text-sm text-muted-foreground">No connected uses.</p>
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
                          <code className="break-all font-mono text-sm font-medium" translate="no">
                            {binding.principalType}:{binding.principalId ?? binding.principalType}
                          </code>
                          <Badge variant={inactive ? "idle" : "done"}>
                            {inactive ? "Inactive" : "Active"}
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
                          · connected {formatDate(binding.createdAt)}
                        </div>
                      </div>
                      {!inactive ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="min-h-11 shrink-0 px-3 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive sm:min-h-9"
                          disabled={busy !== null}
                          onClick={() => void revokeBinding(binding.id)}
                        >
                          {busy === `binding:${binding.id}` ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                          Disconnect
                        </Button>
                      ) : null}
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
                      className="min-h-11 shrink-0 px-3 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive sm:min-h-9"
                      disabled={busy !== null}
                      onClick={() => void revokeSession(session.id)}
                    >
                      {busy === `session:${session.id}` ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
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
          {highlightRequestId &&
          access.isSuccess &&
          !access.requests.some((request) => request.id === highlightRequestId) ? (
            <SettledRequestNotice
              requestId={highlightRequestId}
              activityPath={`/admin/vault/${encodeURIComponent(itemId)}/activity`}
            />
          ) : null}
          <AccessRequestsPanel
            requests={access.requests}
            isPending={access.isPending}
            busyId={access.busyId}
            onDecide={(requestId, decision) => access.decide(requestId, decision)}
            highlightId={highlightRequestId}
          />
        </TabsContent>

        <TabsContent value="activity">
          <GrantHistoryPanel ref={ref} limit={100} />
        </TabsContent>
      </Tabs>

      <AlertDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !busy?.startsWith("revoke:")) setRevokeTarget(null);
        }}
      >
        <AlertDialogContent data-assist-surface="Vault item > Remove access">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {revokeTarget?.kind === "block" ? "Remove block" : "Remove access"}
              {revokeTarget ? ` for ${revokeTarget.label}?` : "?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {revokeTarget?.kind === "block"
                ? "Removing this block may allow the principal through another broader grant."
                : "Future use will be denied and active Vault sessions for this item will end. Material already handed to a process cannot be recalled."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {revokeTarget ? (
            <div className="space-y-2 text-sm">
              {revokeTarget.grants.map((grantRecord) => {
                const principal = resolveVaultPrincipal(
                  {
                    principalType: grantRecord.principalType,
                    principalId: grantRecord.principalId,
                    projectId: grantRecord.projectId,
                  },
                  principalDirectory,
                );
                return (
                  <div key={grantRecord.id} className="rounded-md border border-border p-3">
                    <VaultPrincipalIdentity resolution={principal} />
                    <p className="mt-2 text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">Rights:</span>{" "}
                      {vaultActionList(grantRecord.actions)}
                    </p>
                    <code className="mt-1 block break-all font-mono text-xs text-muted-foreground" translate="no">
                      grant:{grantRecord.id}
                    </code>
                  </div>
                );
              })}
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy?.startsWith("revoke:") === true}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="min-h-11 bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={!revokeTarget || busy?.startsWith("revoke:") === true}
              onClick={(event) => {
                event.preventDefault();
                if (revokeTarget) void revokeGrants(revokeTarget);
              }}
            >
              {busy?.startsWith("revoke:") ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Trash2 className="h-4 w-4" aria-hidden="true" />
              )}
              {revokeTarget?.kind === "block" ? "Remove block" : "Remove access"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
