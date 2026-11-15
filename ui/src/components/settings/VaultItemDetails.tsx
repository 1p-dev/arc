import { forwardRef, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  FileKey2,
  KeyRound,
  Loader2,
  Plug,
  Plus,
  RefreshCw,
  ShieldOff,
  Trash2,
  Users,
  X,
  type LucideIcon,
  type LucideProps,
} from "lucide-react";
import EmptyState from "@/components/EmptyState";
import PageHeader from "@/components/PageHeader";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader, SubsectionHeader } from "@/components/SectionHeader";
import { Skeleton } from "@/components/ui/skeleton";
import { VaultItemBadges } from "@/components/settings/vault/VaultItemRow";
import {
  VAULT_BUTTON_CLASS,
  VAULT_CHIP_CLASS,
  VAULT_DANGER_BUTTON_CLASS,
  VAULT_KIND_LABELS,
  VAULT_ROW_CLASS,
  VAULT_ROW_HIGHLIGHT_CLASS,
  VaultBadge,
  VaultSectionSkeleton,
} from "@/components/settings/vault/vault-ui";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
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

/** The item's mark in its header: the golden key when it lives only in the vault, the muted file key beside an older copy. */
const NativeKeyIcon = forwardRef<SVGSVGElement, LucideProps>(({ className, ...props }, ref) => (
  <KeyRound
    ref={ref}
    {...props}
    className={cn(className, "text-yellow-500 dark:text-yellow-400")}
    aria-label="Stored natively in the vault"
    role="img"
  />
));
NativeKeyIcon.displayName = "NativeKeyIcon";

const LegacyKeyIcon = forwardRef<SVGSVGElement, LucideProps>(({ className, ...props }, ref) => (
  <FileKey2 ref={ref} {...props} className={cn(className, "text-muted-foreground")} aria-hidden="true" />
));
LegacyKeyIcon.displayName = "LegacyKeyIcon";

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="break-words text-sm text-foreground">{children}</dd>
    </div>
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
  onTitle,
}: {
  itemId: string;
  tab: "overview" | "requests" | "activity";
  /** Reports the pending-request count so the page can badge its Requests tab. */
  onPendingCount?: (count: number) => void;
  /** Reports the item's name, which labels the page's first tab (ui-design, a detail page). */
  onTitle?: (itemId: string, title: string) => void;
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
    if (!itemTitle) return;
    setPageSubtitle(itemTitle);
    onTitle?.(itemId, itemTitle);
  }, [itemId, itemTitle, onTitle, setPageSubtitle]);
  const showSkeleton = useDelayedTrue(details.isPending, LOADER_DELAY_MS);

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
    return showSkeleton ? (
      <div className="space-y-10" aria-busy="true" aria-label="Loading vault item">
        <div className="flex items-start gap-3">
          <Skeleton className="h-[50px] w-[50px] shrink-0 rounded-lg" />
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-7 w-64 max-w-full rounded-md" />
            <Skeleton className="h-4 w-96 max-w-full rounded-md" />
          </div>
        </div>
        <VaultSectionSkeleton rows={3} label="Loading the item's access" />
      </div>
    ) : null;
  }

  if (details.error || !details.data) {
    return (
      <EmptyState
        size="lg"
        icon={AlertCircle}
        title="Couldn't open this item"
        description={details.error ? errorMessage(details.error) : "The item could not be loaded."}
        action={(
          <>
            <Button variant="outline" size="sm" className={VAULT_BUTTON_CLASS} onClick={() => navigate("/admin/vault/items")}>
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> Back to Vault
            </Button>
            <Button size="sm" className={VAULT_BUTTON_CLASS} disabled={details.isFetching} onClick={() => void details.refetch()}>
              <RefreshCw className={cn("h-3.5 w-3.5", details.isFetching && "animate-spin")} aria-hidden="true" /> Try again
            </Button>
          </>
        )}
      />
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
  // operator can share an agent into any project, or every project ("all").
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

  const sharingStatus = (
    <span className="inline-flex h-9 items-center gap-1.5 text-xs text-muted-foreground" role="status">
      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> Sharing…
    </span>
  );
  const groupLabelClass = "flex min-h-9 items-center gap-1.5 text-xs text-muted-foreground sm:w-32 sm:shrink-0";
  const activeGrants = grants.filter((grantRecord) => grantRecord.expiresAt === undefined || grantRecord.expiresAt > Date.now()).length;
  const activeBindings = bindings.filter(
    (binding) => binding.revokedAt === undefined && (binding.expiresAt === undefined || binding.expiresAt > Date.now()),
  ).length;

  return (
    <div
      className="space-y-10"
      data-vault-page
      data-assist-surface={`Vault item > ${{ overview: "Overview", requests: "Requests", activity: "Activity" }[tab]}`}
    >
      <Tabs value={tab}>

        <TabsContent value="overview" className="mt-0 space-y-10">
          <PageHeader
            icon={(item.metadata.exposure === "legacy-exposed" ? LegacyKeyIcon : NativeKeyIcon) as LucideIcon}
            title={item.metadata.title}
            titleAction={<div className="flex flex-wrap items-center gap-1.5"><VaultItemBadges item={item} /></div>}
            description={item.metadata.description ?? "No description yet. Edit details from the item's menu on the Vault page to add one; agents use it to choose the right item."}
          />

          <section aria-labelledby="vault-item-details-heading" className="space-y-4">
            <SectionHeader
              headingId="vault-item-details-heading"
              testId="vault-item-details-header"
              title="Details"
              description="What the vault knows about this item. The stored value is never shown."
            />
            <div className="space-y-4 rounded-xl bg-card px-4 py-4 shadow-surface sm:px-5">
              <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
                <Fact label="Type">{VAULT_KIND_LABELS[item.metadata.kind]}</Fact>
                <Fact label="Project">{ownerProject}</Fact>
                <Fact label="Version">{item.currentVersion}</Fact>
                <Fact label="Created">{formatDate(item.createdAt)}</Fact>
                <Fact label="Updated">{formatDate(item.updatedAt)}</Fact>
                <Fact label="Reference">
                  <code className="font-mono text-xs" title={item.ref.id} translate="no">{item.ref.id.slice(0, 8)}</code>
                </Fact>
              </dl>
              {(item.metadata.tags.length > 0 || item.metadata.aliases.length > 0) && (
                <div className="flex flex-wrap items-center gap-1.5 border-t border-border pt-3">
                  <span className="mr-1 text-xs text-muted-foreground">Tags and aliases</span>
                  {item.metadata.tags.map((tag) => (
                    <button
                      key={`tag:${tag}`}
                      type="button"
                      data-vault-chip=""
                      title={`Search for ${tag}`}
                      onClick={() => navigate(`/admin/vault/items?query=${encodeURIComponent(tag)}`)}
                      className={VAULT_CHIP_CLASS}
                    >
                      <Badge variant="secondary">{tag}</Badge>
                    </button>
                  ))}
                  {item.metadata.aliases.map((alias) => (
                    <button
                      key={`alias:${alias}`}
                      type="button"
                      data-vault-chip=""
                      title={`Search for ${alias}`}
                      onClick={() => navigate(`/admin/vault/items?query=${encodeURIComponent(alias)}`)}
                      className={VAULT_CHIP_CLASS}
                    >
                      <Badge variant="outline">{alias}</Badge>
                    </button>
                  ))}
                </div>
              )}
            </div>
            {item.metadata.exposure === "legacy-exposed" && (
              <Notice tone="warning" accent>
                <AlertTriangle aria-hidden="true" />
                <NoticeText>
                  This item is in the vault, but an older copy (an environment variable or a file) can still be read by older apps. Move those apps over and test them before removing the old copy.
                </NoticeText>
              </Notice>
            )}
          </section>

          <section aria-labelledby="vault-item-share-heading" className="space-y-4">
            <SectionHeader
              headingId="vault-item-share-heading"
              testId="vault-item-share-header"
              title="Share"
              description={canReadValue
                ? "Projects and agents shared here can find and use this item, and you can let them read this secure note too."
                : "Projects and agents shared here can find and use this item."}
              actions={(
                <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground sm:min-h-8">
                  <Switch
                    checked={item.accessMode === "operator-managed"}
                    disabled={busy === "access-mode"}
                    onCheckedChange={(checked) => void changeAccessMode(checked)}
                    aria-label="Only operators can share this item"
                  />
                  Only operators can share
                </label>
              )}
            />
            <div className={SECTION_LIST_CLASS}>
              <div className={cn("space-y-2", VAULT_ROW_CLASS)}>
                <SubsectionHeader title="Projects" />
                <div className="flex flex-wrap items-center gap-1.5">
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
                  {busy?.startsWith("grant:project:") ? sharingStatus : null}
                  <ProjectPicker
                    projects={projects}
                    onChange={(id) => void grant("project", id, projectRead)}
                    excludeIds={projectChips.map((chip) => chip.id ?? "")}
                    disabled={busy !== null}
                    trigger={addChipTrigger("Add project")}
                  />
                </div>
                {canReadValue && (
                  <label className="flex min-h-11 items-center gap-2 text-xs text-muted-foreground sm:min-h-8">
                    <Checkbox
                      checked={projectRead}
                      onCheckedChange={(checked) => setProjectRead(checked === true)}
                    />
                    Projects added now can also read this secure note.
                  </label>
                )}
              </div>
              <div className={cn("space-y-2", VAULT_ROW_CLASS)}>
                <SubsectionHeader title="Agents" />
                <div className="space-y-2">
                  {hasTrustedChip || unscopedAgentChips.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={groupLabelClass}>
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
                        <span className={groupLabelClass}>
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
                    {busy?.startsWith("grant:agent:") || busy?.startsWith("grant:trusted-agents:") ? sharingStatus : null}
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
                          className="inline-flex min-h-11 items-center gap-1 rounded-full px-2 text-xs text-muted-foreground transition-colors hover:text-foreground sm:min-h-9"
                        >
                          in <span className="font-medium text-foreground">{agentScope === "all" ? "all projects" : (projectNames.get(scopeProjectId) ?? scopeProjectId)}</span>
                          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      }
                    />
                  </div>
                </div>
                {canReadValue && (
                  <label className="flex min-h-11 items-center gap-2 text-xs text-muted-foreground sm:min-h-8">
                    <Checkbox
                      checked={principalRead}
                      onCheckedChange={(checked) => setPrincipalRead(checked === true)}
                    />
                    Agents added now can also read this secure note.
                  </label>
                )}
              </div>
            </div>
          </section>

          <div ref={currentAccessRef} tabIndex={-1} className="outline-none">
            <section aria-labelledby="vault-item-access-heading" className="min-w-0 space-y-4">
              <SectionHeader
                headingId="vault-item-access-heading"
                testId="vault-item-access-header"
                title="Current access"
                count={grants.length > 0 ? <SectionCount value={activeGrants} label={activeGrants === 1 ? "active grant" : "active grants"} /> : undefined}
                description="Every grant on this item, with its exact recipient, scope and rights. A block wins over a broader share."
              />
              {highlightGrantId && !grants.some((grantRecord) => grantRecord.id === highlightGrantId) ? (
                <Notice role="status">
                  <NoticeText>
                    Grant <code className="break-all font-mono" translate="no">{highlightGrantId}</code> is no longer
                    active. Its removal is still in Activity.
                  </NoticeText>
                </Notice>
              ) : null}
              {grants.length === 0 ? (
                <EmptyState icon={ShieldOff} title="Nobody has access" description="Share the item with a project or an agent above, and the grant shows here." />
              ) : (
                <div className={SECTION_LIST_CLASS}>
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
                          "flex flex-col gap-3 outline-none sm:flex-row sm:items-start sm:justify-between",
                          VAULT_ROW_CLASS,
                          highlighted && VAULT_ROW_HIGHLIGHT_CLASS,
                        )}
                      >
                        <div className="min-w-0 space-y-2">
                          <VaultPrincipalIdentity
                            resolution={principal}
                            adornment={(
                              <VaultBadge tone={expired ? "neutral" : grantRecord.effect === "deny" ? "danger" : "success"}>
                                {expired ? "Expired" : grantRecord.effect === "deny" ? "Blocked" : "Active"}
                              </VaultBadge>
                            )}
                          />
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
                            className={cn(VAULT_DANGER_BUTTON_CLASS, "shrink-0 self-start")}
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
            </section>
          </div>

          <section aria-labelledby="vault-item-uses-heading" className="min-w-0 space-y-4">
            <SectionHeader
              headingId="vault-item-uses-heading"
              testId="vault-item-uses-header"
              title="Connected uses"
              count={bindings.length > 0 ? <SectionCount value={activeBindings} label="active" /> : undefined}
              description="Automatic ways this item is being used, made from its grants. Disconnecting one leaves the grant in place."
            />
            {bindings.length === 0 ? (
              <EmptyState icon={Plug} title="No connected uses" description="When an agent's tool or a provider is set up to use this item, it shows here." />
            ) : (
              <div className={SECTION_LIST_CLASS}>
                {bindings.map((binding) => {
                  const inactive =
                    binding.revokedAt !== undefined ||
                    (binding.expiresAt !== undefined && binding.expiresAt <= Date.now());
                  return (
                    <div key={binding.id} className={cn("flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between", VAULT_ROW_CLASS)}>
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <code className="break-all font-mono text-sm font-medium" translate="no">
                            {binding.principalType}:{binding.principalId ?? binding.principalType}
                          </code>
                          <VaultBadge tone={inactive ? "neutral" : "success"}>
                            {inactive ? "Inactive" : "Active"}
                          </VaultBadge>
                        </div>
                        <p className="break-words text-xs text-muted-foreground">{binding.purpose}</p>
                        <div className="break-all font-mono text-xs text-muted-foreground">
                          {policySummary(binding.policy)}
                        </div>
                        <div className="text-xs text-muted-foreground">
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
                          className={cn(VAULT_DANGER_BUTTON_CLASS, "shrink-0 self-start")}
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
          </section>

          {sessions.length > 0 && (
            <section aria-labelledby="vault-item-sessions-heading" className="space-y-4">
              <SectionHeader
                headingId="vault-item-sessions-heading"
                testId="vault-item-sessions-header"
                title="Active sessions"
                count={<SectionCount value={sessions.length} label={sessions.length === 1 ? "session" : "sessions"} />}
                description="Processes using this item right now. Ending one stops its use at once."
              />
              <div className={SECTION_LIST_CLASS}>
                {sessions.map((session) => (
                  <div key={session.id} className={cn("flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between", VAULT_ROW_CLASS)}>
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
                      className={cn(VAULT_DANGER_BUTTON_CLASS, "shrink-0 self-start sm:self-center")}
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
            </section>
          )}
        </TabsContent>

        <TabsContent value="requests" className="mt-0 space-y-4">
          <section aria-labelledby="vault-item-requests-heading" className="space-y-4">
            <SectionHeader
              headingId="vault-item-requests-heading"
              testId="vault-item-requests-header"
              title="Requests"
              count={access.isPending ? undefined : <SectionCount value={access.requests.length} label="waiting" />}
              description={`Sharing changes for ${item.metadata.title} waiting for your decision.`}
            />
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
          </section>
        </TabsContent>

        <TabsContent value="activity" className="mt-0">
          <GrantHistoryPanel
            itemRef={ref}
            limit={100}
            description={`Every share, block and decision on ${item.metadata.title}, newest first. A record stays after its access is removed.`}
          />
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
                  <div key={grantRecord.id} className="rounded-xl bg-card p-3 shadow-surface">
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
