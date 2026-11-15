/* eslint-disable react-refresh/only-export-components */
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, Inbox, KeyRound, Loader2, ShieldAlert, X } from "lucide-react";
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
import EmptyState from "@/components/EmptyState";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import {
  createVaultApi,
  type VaultAccessEvent,
  type VaultAccessRequest,
  type VaultActorRef,
  type VaultCapability,
  type VaultCapabilityGrant,
  type VaultCapabilityRequest,
  type VaultRef,
} from "@/gateway/vaultApi";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { cn } from "@/lib/utils";
import { useAgentsMonitor } from "@/monitors/hooks";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import {
  VAULT_BUTTON_CLASS,
  VAULT_DANGER_BUTTON_CLASS,
  VAULT_LINK_CLASS,
  VAULT_ROW_CLASS,
  VAULT_ROW_HIGHLIGHT_CLASS,
  VaultBadge,
  VaultRowsSkeleton,
  type VaultTone,
} from "./vault/vault-ui";

/** A request's row: its severity as a short bar at the left, amber for access and red for a block (ui-design). */
function requestRowClass(effect: "allow" | "deny", highlighted: boolean): string {
  return cn(
    VAULT_ROW_CLASS,
    // After the row's padding, so the bar has its own room at the left.
    "relative flex flex-col gap-3 pl-6 sm:flex-row sm:items-start sm:justify-between sm:pl-7",
    "before:absolute before:bottom-3 before:left-2.5 before:top-3 before:w-[3px] before:rounded-full",
    effect === "deny" ? "before:bg-[hsl(var(--tone-danger))]" : "before:bg-[hsl(var(--tone-warning))]",
    highlighted && VAULT_ROW_HIGHLIGHT_CLASS,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatDate(timestamp: number): string {
  return new Date(timestamp).toLocaleString();
}

type DirectoryAgent = { id: string; name?: string };
type DirectoryProject = { id: string; name: string };

export type VaultPrincipalDirectory = {
  agents: readonly DirectoryAgent[];
  projects: readonly DirectoryProject[];
  agentsReady: boolean;
  projectsReady: boolean;
};

export type VaultPrincipalResolution = {
  typeLabel: string;
  displayName: string;
  exactId: string;
  scopeLabel: string;
  status: "known" | "unknown" | "checking";
  warnings: string[];
};

const PRINCIPAL_TYPE_LABELS: Record<VaultActorRef["principalType"], string> = {
  operator: "Operator",
  "main-agent": "Main agent",
  agent: "Agent",
  project: "Project",
  "trusted-agents": "Trusted agents",
  integration: "Integration",
};

/** Resolve a Vault actor without replacing its authoritative type and ID. */
export function resolveVaultPrincipal(
  actor: VaultActorRef,
  directory: VaultPrincipalDirectory,
): VaultPrincipalResolution {
  const warnings: string[] = [];
  const typeLabel = PRINCIPAL_TYPE_LABELS[actor.principalType];
  const exactId = actor.principalId
    ? `${actor.principalType}:${actor.principalId}`
    : actor.principalType;
  const scopeProject = actor.projectId
    ? directory.projects.find((project) => project.id === actor.projectId)
    : undefined;
  let scopeStatus: VaultPrincipalResolution["status"] = "known";
  if (actor.projectId && !scopeProject) {
    scopeStatus = directory.projectsReady ? "unknown" : "checking";
    if (directory.projectsReady) warnings.push("No current project matches this scope ID.");
  }
  const scopeLabel = actor.projectId
    ? `Project ${scopeProject?.name ?? actor.projectId}`
    : "All projects";

  if (actor.principalType === "agent") {
    if (!actor.principalId) {
      return {
        typeLabel,
        displayName: "Missing agent ID",
        exactId,
        scopeLabel,
        status: "unknown",
        warnings: ["This record does not contain an agent ID.", ...warnings],
      };
    }
    const agent = directory.agents.find((candidate) => candidate.id === actor.principalId);
    const identityStatus = agent ? "known" : directory.agentsReady ? "unknown" : "checking";
    if (!agent && directory.agentsReady) warnings.unshift("No current agent matches this ID.");
    return {
      typeLabel,
      displayName: agent?.name || actor.principalId,
      exactId,
      scopeLabel,
      status:
        identityStatus === "unknown" || scopeStatus === "unknown"
          ? "unknown"
          : identityStatus === "checking" || scopeStatus === "checking"
            ? "checking"
            : "known",
      warnings,
    };
  }

  if (actor.principalType === "project") {
    if (!actor.principalId) {
      return {
        typeLabel,
        displayName: "Missing project ID",
        exactId,
        scopeLabel,
        status: "unknown",
        warnings: ["This record does not contain a project ID.", ...warnings],
      };
    }
    const project = directory.projects.find((candidate) => candidate.id === actor.principalId);
    const identityStatus = project ? "known" : directory.projectsReady ? "unknown" : "checking";
    if (!project && directory.projectsReady) warnings.unshift("No current project matches this ID.");
    if (actor.projectId && actor.projectId !== actor.principalId) {
      warnings.unshift("The project recipient and project scope do not match.");
    }
    return {
      typeLabel,
      displayName: project?.name ?? actor.principalId,
      exactId,
      scopeLabel,
      status:
        actor.projectId && actor.projectId !== actor.principalId
          ? "unknown"
          : identityStatus === "unknown" || scopeStatus === "unknown"
            ? "unknown"
            : identityStatus === "checking" || scopeStatus === "checking"
              ? "checking"
              : "known",
      warnings,
    };
  }

  const displayName =
    actor.principalType === "trusted-agents"
      ? "All trusted agents"
      : actor.principalType === "main-agent"
        ? "Main agent"
        : actor.principalType === "operator"
          ? "Player One operator"
          : (actor.principalId ?? "Integration");
  return { typeLabel, displayName, exactId, scopeLabel, status: scopeStatus, warnings };
}

export function VaultPrincipalIdentity({
  resolution,
  compact = false,
  showScope = true,
  adornment,
}: {
  resolution: VaultPrincipalResolution;
  compact?: boolean;
  showScope?: boolean;
  /** A state that belongs beside the name, such as a grant's Active or Blocked. */
  adornment?: ReactNode;
}) {
  return (
    <div className={cn("min-w-0", compact ? "text-xs" : "text-sm")}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium text-foreground">
          {resolution.typeLabel} · {resolution.displayName}
        </span>
        {resolution.status === "unknown" ? <VaultBadge tone="warning">Unverified</VaultBadge> : null}
        {resolution.status === "checking" ? <VaultBadge tone="neutral">Checking identity</VaultBadge> : null}
        {adornment}
      </div>
      <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-muted-foreground">
        <code className="break-all font-mono" translate="no">{resolution.exactId}</code>
        {showScope ? <span>· {resolution.scopeLabel}</span> : null}
      </div>
      {resolution.warnings.map((warning) => (
        <p key={warning} className="mt-1 flex items-start gap-1.5 text-[hsl(var(--tone-warning-fg))]">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{warning}</span>
        </p>
      ))}
    </div>
  );
}

function eventLabel(event: VaultAccessEvent): string {
  switch (event.type) {
    case "grant-created":
      return event.effect === "deny" ? "Access blocked" : "Access granted";
    case "grant-revoked":
      return "Access revoked";
    case "request-created":
      return "Access requested";
    case "request-approved":
      return "Request approved";
    case "request-denied":
      return "Request denied";
    case "access-mode-changed":
      return "Sharing control changed";
  }
}

const ACTION_LABELS: Record<string, string> = {
  discover: "find",
  use: "use",
  read: "read",
  manage: "manage",
  share: "share",
  delete: "delete",
};

export function vaultActionList(actions: readonly string[]): string {
  return actions.map((action) => ACTION_LABELS[action] ?? action).join(", ");
}

const ACTION_DESCRIPTIONS: Record<string, string> = {
  discover: "Find this item",
  use: "Use this item through approved tools",
  read: "Read the stored value (secure notes only)",
  manage: "Change this item",
  share: "Share it and remove access",
  delete: "Delete this item",
};

function approvalProblems(
  request: VaultAccessRequest,
  requester: VaultPrincipalResolution,
  target: VaultPrincipalResolution,
): string[] {
  const problems = [...requester.warnings, ...target.warnings];
  if (request.requester.principalType !== "agent") {
    problems.push("The requester is not an authenticated agent identity.");
  }
  if (!request.requester.projectId) problems.push("The requester has no recorded project scope.");
  if (!request.target.projectId) problems.push("The recipient has no recorded project scope.");
  if (request.actions.length === 0) problems.push("The request contains no access rights.");
  if (!request.itemId.trim()) problems.push("The request contains no item ID.");
  return [...new Set(problems)];
}

/**
 * Pending operator access requests (the project-ACL sharing queue), polled so
 * the Requests tab badge stays current. `ref` scopes to one item; otherwise the
 * queue covers the whole installation (allProjects) or the current project.
 */
export function useAccessRequests({
  ref,
  allProjects = true,
  highlightId,
}: {
  ref?: VaultRef;
  allProjects?: boolean;
  highlightId?: string | null;
} = {}) {
  const gateway = useGateway();
  const queryClient = useQueryClient();
  const { selectedProjectId } = useProject();
  const api = useMemo(
    () => createVaultApi(gateway, { projectId: selectedProjectId }),
    [gateway, selectedProjectId],
  );
  const query = useQuery({
    queryKey: ["vault", "access-requests", ref?.id ?? "all", allProjects, selectedProjectId],
    queryFn: () => api.accessRequests("pending", { allProjects, ref }),
    staleTime: 3_000,
    refetchInterval: 15_000,
  });
  const [busyId, setBusyId] = useState<string | null>(null);

  const requests = useMemo(() => {
    const values = [...(query.data ?? [])];
    values.sort((left, right) => {
      if (left.id === highlightId) return -1;
      if (right.id === highlightId) return 1;
      return right.createdAt - left.createdAt;
    });
    return values;
  }, [highlightId, query.data]);

  const decide = useCallback(
    async (requestId: string, decision: "approve" | "deny") => {
      setBusyId(`${requestId}:${decision}`);
      try {
        await api.decideAccessRequest(requestId, decision);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["vault", "access-requests"] }),
          queryClient.invalidateQueries({ queryKey: ["vault", "access-history"] }),
          queryClient.invalidateQueries({ queryKey: ["vault", "item"] }),
        ]);
        toast.success(decision === "approve" ? "Access granted" : "Request denied");
        return true;
      } catch (error) {
        toast.error(`Couldn't ${decision} the request: ${errorMessage(error)}`);
        return false;
      } finally {
        setBusyId(null);
      }
    },
    [api, queryClient],
  );

  return { requests, isPending: query.isPending, isSuccess: query.isSuccess, busyId, decide };
}

/**
 * Pending capability requests, the whole installation's. One query shared by
 * the Capabilities section and the Requests tab's link check.
 */
export function useCapabilityRequests() {
  const gateway = useGateway();
  const { selectedProjectId } = useProject();
  const api = useMemo(
    () => createVaultApi(gateway, { projectId: selectedProjectId }),
    [gateway, selectedProjectId],
  );
  return useQuery({
    queryKey: ["vault", "capability-requests", selectedProjectId],
    queryFn: () => api.capabilityRequests("pending"),
    staleTime: 3_000,
    refetchInterval: 15_000,
  });
}

/**
 * Path-driven tab switch: navigates to the tab's route. Tab state lives in the
 * URL path, so any `?request=` highlight param is dropped on tab switch (it
 * only applies to the requests tab it deep-linked to).
 */
export function useTabNavigate(basePath: string, defaultTab: string) {
  const navigate = useNavigate();
  return useCallback(
    (next: string) => {
      navigate(next === defaultTab ? basePath : `${basePath}/${next}`);
    },
    [basePath, defaultTab, navigate],
  );
}

/** Flat pending-request rows with approve/deny. Used on both vault pages. */
export function AccessRequestsPanel({
  requests,
  isPending,
  busyId,
  onDecide,
  showItemLink = false,
  highlightId,
}: {
  requests: VaultAccessRequest[];
  isPending: boolean;
  busyId: string | null;
  onDecide: (requestId: string, decision: "approve" | "deny") => void | boolean | Promise<void | boolean>;
  showItemLink?: boolean;
  highlightId?: string | null;
}) {
  const gateway = useGateway();
  const { projects, loading: projectsLoading, selectedProjectId } = useProject();
  const { data: agentsData, loading: agentsLoading } = useAgentsMonitor();
  const directory = useMemo<VaultPrincipalDirectory>(
    () => ({
      agents: agentsData?.agents ?? [],
      projects,
      agentsReady: agentsData !== null && !agentsLoading,
      projectsReady: !projectsLoading,
    }),
    [agentsData, agentsLoading, projects, projectsLoading],
  );
  const api = useMemo(
    () => createVaultApi(gateway, { projectId: selectedProjectId }),
    [gateway, selectedProjectId],
  );
  const [reviewRequestId, setReviewRequestId] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const showSkeleton = useDelayedTrue(isPending, LOADER_DELAY_MS);
  const reviewRequest = requests.find((request) => request.id === reviewRequestId) ?? null;
  const itemQuery = useQuery({
    queryKey: ["vault", "approval-item", reviewRequest?.itemId ?? "none", selectedProjectId],
    queryFn: () => {
      if (!reviewRequest) throw new Error("No access request selected");
      return api.item({ source: "vault", provider: "player-one", id: reviewRequest.itemId });
    },
    enabled: reviewRequest !== null,
    staleTime: 5_000,
    retry: 1,
  });

  const restorePanelFocus = () => {
    window.requestAnimationFrame(() => panelRef.current?.focus());
  };

  async function decideRequest(request: VaultAccessRequest, decision: "approve" | "deny") {
    const decided = await onDecide(request.id, decision);
    if (decided === false) return;
    setReviewRequestId(null);
    restorePanelFocus();
  }

  if (isPending) {
    return showSkeleton ? <VaultRowsSkeleton rows={2} label="Loading access requests" /> : null;
  }
  if (requests.length === 0) {
    return <EmptyState icon={Inbox} title="No requests waiting" description="When an agent asks for access to an item, its request shows here for you to approve or deny." />;
  }
  return (
    <>
      <div ref={panelRef} tabIndex={-1} className={cn(SECTION_LIST_CLASS, "outline-none")}>
        {requests.map((request, index) => {
          const target = resolveVaultPrincipal(request.target, directory);
          const requester = resolveVaultPrincipal(request.requester, directory);
          const contextId = `vault-request-context-${index}`;
          return (
            <div
              key={request.id}
              data-vault-request={request.id}
              className={requestRowClass(request.effect, request.id === highlightId)}
            >
              <div id={contextId} className="min-w-0 space-y-2">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  {showItemLink ? (
                    // The list page holds every item's requests, so each row says
                    // which item it is for (#753 C); an item's own page does not
                    // need to repeat its name.
                    <>
                      <span className="text-sm font-medium text-foreground">
                        {request.itemTitle ?? `Vault item ${request.itemId.slice(0, 8)}`}
                      </span>
                      <Link to={`/admin/vault/${encodeURIComponent(request.itemId)}`} className={cn("text-xs", VAULT_LINK_CLASS)}>
                        Open item
                      </Link>
                    </>
                  ) : null}
                  <VaultBadge tone={request.effect === "deny" ? "danger" : "warning"}>
                    {request.effect === "deny" ? "Block request" : "Waiting"}
                  </VaultBadge>
                </div>
                <VaultPrincipalIdentity resolution={target} compact />
                <div className="text-xs text-muted-foreground">
                  <span>Requested by </span>
                  <span className="font-medium text-foreground">{requester.displayName}</span>
                  <span> · </span>
                  <code className="break-all font-mono" translate="no">{requester.exactId}</code>
                  <span> · {formatDate(request.createdAt)}</span>
                </div>
                <p className="text-xs text-muted-foreground">
                  Asks to {vaultActionList(request.actions)}
                  {request.reason ? ` · ${request.reason}` : ""}
                </p>
              </div>
              <div className="flex shrink-0 gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={cn(VAULT_BUTTON_CLASS, "flex-1 sm:flex-none")}
                  aria-describedby={contextId}
                  disabled={busyId !== null}
                  onClick={() => void decideRequest(request, "deny")}
                >
                  {busyId === `${request.id}:deny` ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  Deny
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className={cn(VAULT_BUTTON_CLASS, "flex-1 sm:flex-none")}
                  aria-describedby={contextId}
                  disabled={busyId !== null}
                  onClick={() => setReviewRequestId(request.id)}
                >
                  <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                  Review approval
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      <AlertDialog
        open={reviewRequest !== null}
        onOpenChange={(open) => {
          if (!open && busyId === null) setReviewRequestId(null);
        }}
      >
        <AlertDialogContent data-assist-surface="Vault > Review access request">
          <AlertDialogHeader>
            <AlertDialogTitle>Review Vault access</AlertDialogTitle>
            <AlertDialogDescription>
              Confirm the exact item, authenticated requester, recipient, scope and rights before granting access.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {reviewRequest ? (() => {
            const requester = resolveVaultPrincipal(reviewRequest.requester, directory);
            const target = resolveVaultPrincipal(reviewRequest.target, directory);
            const problems = approvalProblems(reviewRequest, requester, target);
            const directoriesReady = requester.status !== "checking" && target.status !== "checking";
            const itemReady = itemQuery.data?.ref.id === reviewRequest.itemId;
            const canApprove = directoriesReady && problems.length === 0 && itemReady;
            const highRisk =
              reviewRequest.target.principalType === "project" ||
              reviewRequest.target.principalType === "trusted-agents" ||
              !reviewRequest.target.projectId ||
              reviewRequest.actions.some((action) => ["manage", "share", "delete", "read"].includes(action));
            return (
              <div className="space-y-4 text-sm">
                <section aria-label="Vault item">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Item</h3>
                  <p className="mt-1 font-medium">
                    {itemQuery.isPending ? "Loading item…" : (itemQuery.data?.metadata.title ?? "Item unavailable")}
                  </p>
                  <code className="mt-0.5 block break-all font-mono text-xs text-muted-foreground" translate="no">
                    vault:{reviewRequest.itemId}
                  </code>
                  {itemQuery.error ? (
                    <p className="mt-1 text-destructive">The item could not be verified. Approval is disabled.</p>
                  ) : null}
                </section>
                <section aria-label="Authenticated requester">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Requested by</h3>
                  <div className="mt-1">
                    <VaultPrincipalIdentity resolution={requester} />
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    This identity comes from the authenticated agent runtime, not from the request text.
                  </p>
                </section>
                <section aria-label="Access recipient">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Grants access to</h3>
                  <div className="mt-1">
                    <VaultPrincipalIdentity resolution={target} />
                  </div>
                </section>
                <section aria-label="Requested rights">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Rights</h3>
                  <ul className="mt-1 list-disc space-y-1 pl-5">
                    {reviewRequest.actions.map((action) => (
                      <li key={action}>{ACTION_DESCRIPTIONS[action] ?? action}</li>
                    ))}
                  </ul>
                </section>
                {reviewRequest.reason ? (
                  <section aria-label="Request reason">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Reason supplied</h3>
                    <p className="mt-1 break-words text-muted-foreground">{reviewRequest.reason}</p>
                  </section>
                ) : null}
                {highRisk ? (
                  <Notice tone="warning" accent>
                    <AlertTriangle aria-hidden="true" />
                    <NoticeText>This request has broad or sensitive rights. Check the recipient and scope carefully.</NoticeText>
                  </Notice>
                ) : null}
                {problems.length > 0 ? (
                  <Notice tone="danger" accent role="status">
                    <NoticeTitle>Approval is unavailable</NoticeTitle>
                    <ul className="mt-1 list-disc space-y-1 pl-5">
                      {problems.map((problem) => <li key={problem}>{problem}</li>)}
                    </ul>
                  </Notice>
                ) : !directoriesReady ? (
                  <p className="flex items-center gap-2 text-muted-foreground" role="status">
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Checking identities…
                  </p>
                ) : null}
                <Notice>
                  <NoticeText>
                    If approved, this access stays active until an operator removes it. The stated reason is context,
                    not proof of identity.
                  </NoticeText>
                </Notice>
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={busyId !== null}>Keep reviewing</AlertDialogCancel>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 text-destructive hover:bg-destructive/10 hover:text-destructive"
                    disabled={busyId !== null}
                    onClick={() => void decideRequest(reviewRequest, "deny")}
                  >
                    {busyId === `${reviewRequest.id}:deny` ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <X className="h-4 w-4" aria-hidden="true" />
                    )}
                    Deny request
                  </Button>
                  <AlertDialogAction
                    className="min-h-11"
                    disabled={!canApprove || busyId !== null}
                    onClick={(event) => {
                      event.preventDefault();
                      void decideRequest(reviewRequest, "approve");
                    }}
                  >
                    {busyId === `${reviewRequest.id}:approve` ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <Check className="h-4 w-4" aria-hidden="true" />
                    )}
                    Approve access
                  </AlertDialogAction>
                </AlertDialogFooter>
              </div>
            );
          })() : null}
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}


/**
 * Gateway capabilities: what an agent may do rather than what it may read.
 *
 * A capability has no Vault item, so there is no item page to hang it off and
 * no item title to name it by; the gateway sends the operator-facing name
 * beside the rows, and this panel is the only place a capability grant is
 * granted, seen or revoked.
 *
 * It is its own section, apart from the item requests (#753 C): a capability
 * request is raised by the exec guard, not by a sharing change, and an operator
 * following a link to an item request must not find an unrelated approval
 * directly beneath it. Approval goes through a review, as an item request's
 * does, so the decision is visibly bound to the request it answers.
 */
export function CapabilityAccessPanel({ highlightId }: { highlightId?: string | null } = {}) {
  const gateway = useGateway();
  const queryClient = useQueryClient();
  const { projects, loading: projectsLoading, selectedProjectId } = useProject();
  const { data: agentsData, loading: agentsLoading } = useAgentsMonitor();
  const api = useMemo(
    () => createVaultApi(gateway, { projectId: selectedProjectId }),
    [gateway, selectedProjectId],
  );
  const directory = useMemo<VaultPrincipalDirectory>(
    () => ({
      agents: agentsData?.agents ?? [],
      projects,
      agentsReady: agentsData !== null && !agentsLoading,
      projectsReady: !projectsLoading,
    }),
    [agentsData, agentsLoading, projects, projectsLoading],
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reviewRequestId, setReviewRequestId] = useState<string | null>(null);

  const requestsQuery = useCapabilityRequests();
  const grantsQuery = useQuery({
    queryKey: ["vault", "capability-grants", selectedProjectId],
    queryFn: () => api.capabilityGrants(),
    staleTime: 3_000,
  });

  const catalogue = useMemo(() => {
    const entries = new Map<string, string>();
    for (const capability of [
      ...(requestsQuery.data?.capabilities ?? []),
      ...(grantsQuery.data?.capabilities ?? []),
    ] as VaultCapability[]) {
      entries.set(capability.id, capability.label);
    }
    return entries;
  }, [grantsQuery.data, requestsQuery.data]);
  const capabilityLabel = useCallback(
    (capabilityId: string) => catalogue.get(capabilityId) ?? capabilityId,
    [catalogue],
  );

  const refresh = useCallback(
    async () =>
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["vault", "capability-requests"] }),
        queryClient.invalidateQueries({ queryKey: ["vault", "capability-grants"] }),
      ]),
    [queryClient],
  );

  const decide = useCallback(
    async (request: VaultCapabilityRequest, decision: "approve" | "deny") => {
      setBusyId(`${request.id}:${decision}`);
      try {
        await api.decideCapabilityRequest(request.id, decision);
        await refresh();
        toast.success(
          decision === "approve"
            ? `${capabilityLabel(request.capabilityId)} granted`
            : "Request denied",
        );
        setReviewRequestId(null);
      } catch (error) {
        toast.error(`Couldn't ${decision} the request: ${errorMessage(error)}`);
      } finally {
        setBusyId(null);
      }
    },
    [api, capabilityLabel, refresh],
  );

  const revoke = useCallback(
    async (grant: VaultCapabilityGrant) => {
      setBusyId(`revoke:${grant.id}`);
      try {
        await api.revokeCapabilityGrant(grant.id);
        await refresh();
        toast.success(`${capabilityLabel(grant.capabilityId)} revoked`);
      } catch (error) {
        toast.error(`Couldn't revoke the grant: ${errorMessage(error)}`);
      } finally {
        setBusyId(null);
      }
    },
    [api, capabilityLabel, refresh],
  );

  const requests = useMemo(() => {
    const values = [...(requestsQuery.data?.requests ?? [])];
    values.sort((left, right) => {
      if (left.id === highlightId) return -1;
      if (right.id === highlightId) return 1;
      return right.createdAt - left.createdAt;
    });
    return values;
  }, [highlightId, requestsQuery.data]);
  const grants = grantsQuery.data?.grants ?? [];
  const reviewRequest = requests.find((request) => request.id === reviewRequestId) ?? null;

  const loading = requestsQuery.isPending || grantsQuery.isPending;
  const showSkeleton = useDelayedTrue(loading, LOADER_DELAY_MS);
  const count = loading || (requests.length === 0 && grants.length === 0)
    ? undefined
    : requests.length > 0
      ? <><SectionCount value={requests.length} label="waiting" />{grants.length > 0 ? ` · ${grants.length} granted` : ""}</>
      : <SectionCount value={grants.length} label="granted" />;

  return (
    <section
      className="space-y-4"
      aria-labelledby="vault-capabilities-heading"
      data-assist-surface="Vault > Capabilities"
    >
      <SectionHeader
        headingId="vault-capabilities-heading"
        testId="vault-capabilities-header"
        title="Capabilities"
        count={count}
        description="What an agent may do on this machine, rather than what it may read, such as inspecting another process. Nobody holds one by default."
      />

      {requests.length === 0 && grants.length === 0 ? (
        loading ? (
          showSkeleton ? <VaultRowsSkeleton rows={2} label="Loading capabilities" /> : null
        ) : (
          <EmptyState icon={KeyRound} title="No capability requests or grants" description="An agent refused for want of a capability asks here, and what you grant stays here until you revoke it." />
        )
      ) : (
        <div className={SECTION_LIST_CLASS}>
          {requests.map((request) => {
            const principal = resolveVaultPrincipal(request.target, directory);
            return (
              <div
                key={request.id}
                data-vault-capability-request={request.id}
                className={requestRowClass(request.effect, request.id === highlightId)}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <p className="text-sm font-medium text-foreground">{capabilityLabel(request.capabilityId)}</p>
                    <VaultBadge tone="warning">Waiting</VaultBadge>
                  </div>
                  <p className="break-words text-xs text-muted-foreground">
                    {principal.displayName} · {principal.scopeLabel} · <code className="break-all font-mono" translate="no">{principal.exactId}</code>
                  </p>
                  {request.reason ? <p className="break-words text-xs text-muted-foreground">{request.reason}</p> : null}
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    className={cn(VAULT_BUTTON_CLASS, "flex-1 sm:flex-none")}
                    disabled={busyId !== null}
                    onClick={() => void decide(request, "deny")}
                  >
                    {busyId === `${request.id}:deny` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
                    Deny
                  </Button>
                  <Button size="sm" className={cn(VAULT_BUTTON_CLASS, "flex-1 sm:flex-none")} disabled={busyId !== null} onClick={() => setReviewRequestId(request.id)}>
                    <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                    Review approval
                  </Button>
                </div>
              </div>
            );
          })}

          {grants.map((grant) => {
            const principal = resolveVaultPrincipal(
              {
                principalType: grant.principalType,
                principalId: grant.principalId,
                projectId: grant.projectId,
              },
              directory,
            );
            return (
              <div
                key={grant.id}
                className={cn("flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between", VAULT_ROW_CLASS)}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <p className="text-sm font-medium text-foreground">{capabilityLabel(grant.capabilityId)}</p>
                    {grant.effect === "deny" ? <VaultBadge tone="danger">Blocked</VaultBadge> : <VaultBadge tone="success">Granted</VaultBadge>}
                  </div>
                  <p className="break-words text-xs text-muted-foreground">
                    {principal.displayName} · {principal.scopeLabel} · <code className="break-all font-mono" translate="no">{principal.exactId}</code>
                  </p>
                </div>
                <Button size="sm" variant="outline" className={VAULT_DANGER_BUTTON_CLASS} disabled={busyId !== null} onClick={() => void revoke(grant)}>
                  {busyId === `revoke:${grant.id}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  Revoke
                </Button>
              </div>
            );
          })}
        </div>
      )}

      <AlertDialog
        open={reviewRequest !== null}
        onOpenChange={(open) => {
          if (!open && busyId === null) setReviewRequestId(null);
        }}
      >
        <AlertDialogContent data-assist-surface="Vault > Review capability request">
          <AlertDialogHeader>
            <AlertDialogTitle>Review capability</AlertDialogTitle>
            <AlertDialogDescription>
              Confirm the capability, the agent and its scope before granting it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {reviewRequest ? (() => {
            const principal = resolveVaultPrincipal(reviewRequest.target, directory);
            const label = capabilityLabel(reviewRequest.capabilityId);
            return (
              <div className="space-y-4 text-sm">
                <section aria-label="Capability">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Capability</h3>
                  <p className="mt-1 font-medium">{label}</p>
                </section>
                <section aria-label="Agent">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Grants it to</h3>
                  <div className="mt-1">
                    <VaultPrincipalIdentity resolution={principal} />
                  </div>
                </section>
                {reviewRequest.reason ? (
                  <section aria-label="Why it was asked for">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      What the agent tried
                    </h3>
                    <p className="mt-1 break-words text-muted-foreground">{reviewRequest.reason}</p>
                  </section>
                ) : null}
                <Notice>
                  <NoticeText>
                    If approved, this agent holds {label} for every command it runs in this scope, until an operator
                    revokes it here.
                  </NoticeText>
                </Notice>
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={busyId !== null}>Keep reviewing</AlertDialogCancel>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 text-destructive hover:bg-destructive/10 hover:text-destructive"
                    disabled={busyId !== null}
                    onClick={() => void decide(reviewRequest, "deny")}
                  >
                    {busyId === `${reviewRequest.id}:deny` ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <X className="h-4 w-4" aria-hidden="true" />
                    )}
                    Deny request
                  </Button>
                  <AlertDialogAction
                    className="min-h-11"
                    disabled={busyId !== null || principal.status !== "known"}
                    onClick={(event) => {
                      event.preventDefault();
                      void decide(reviewRequest, "approve");
                    }}
                  >
                    {busyId === `${reviewRequest.id}:approve` ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <Check className="h-4 w-4" aria-hidden="true" />
                    )}
                    Approve capability
                  </AlertDialogAction>
                </AlertDialogFooter>
              </div>
            );
          })() : null}
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

/**
 * Said when a link names a request neither queue holds any more, as a `?grant=`
 * link to a removed grant says so on the item page (#753 B). The pending lists
 * are the only thing the page reads, so the notice names the outcomes it could
 * be rather than guessing which, and points at Activity, where the decision is.
 */
export function SettledRequestNotice({
  requestId,
  activityPath = "/admin/vault/activity",
}: {
  requestId: string;
  activityPath?: string;
}) {
  return (
    <Notice role="status" aria-label="Request no longer pending">
      <NoticeText>
        Request <code className="break-all font-mono" translate="no">{requestId}</code> is no longer pending: it was
        already approved, denied or expired. Its outcome is in{" "}
        <Link to={activityPath} className="text-brand-icon underline-offset-2 hover:underline">
          Activity
        </Link>
        .
      </NoticeText>
    </Notice>
  );
}

/**
 * The list page's Requests tab: the item requests and the capabilities, each in
 * its own section, and what a request link found (#753 B, C).
 *
 * A link is judged settled only when both queues have answered and neither
 * holds it, and only when the item queue covers every project; with the page
 * narrowed to one project a request elsewhere would look settled when it is not.
 */
export function VaultRequestsPanels({
  access,
  highlightId,
  allProjects,
  onAllProjectsChange,
}: {
  access: ReturnType<typeof useAccessRequests>;
  highlightId: string | null;
  allProjects: boolean;
  /** Offers the All projects box in the section's header when given. */
  onAllProjectsChange?: (allProjects: boolean) => void;
}) {
  const capabilityRequests = useCapabilityRequests();
  const settled =
    Boolean(highlightId) &&
    allProjects &&
    access.isSuccess &&
    capabilityRequests.isSuccess &&
    !access.requests.some((request) => request.id === highlightId) &&
    !(capabilityRequests.data?.requests ?? []).some((request) => request.id === highlightId);
  const waiting = access.requests.length;
  return (
    <div className="space-y-10">
      {settled && highlightId ? <SettledRequestNotice requestId={highlightId} /> : null}
      <section className="space-y-4" aria-labelledby="vault-item-requests-heading">
        <SectionHeader
          headingId="vault-item-requests-heading"
          testId="vault-item-requests-header"
          title="Item access"
          count={access.isPending ? undefined : <SectionCount value={waiting} label="waiting" />}
          description="Agents asking to use or share a stored item. Approving one goes through a review of exactly who gets what."
          actions={onAllProjectsChange ? (
            <label
              htmlFor="vault-requests-all-projects"
              className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground sm:min-h-8"
            >
              <Checkbox
                id="vault-requests-all-projects"
                checked={allProjects}
                onCheckedChange={(checked) => onAllProjectsChange(checked === true)}
              />
              All projects
            </label>
          ) : undefined}
        />
        <AccessRequestsPanel
          requests={access.requests}
          isPending={access.isPending}
          busyId={access.busyId}
          onDecide={(requestId, decision) => access.decide(requestId, decision)}
          showItemLink
          highlightId={highlightId}
        />
      </section>
      <CapabilityAccessPanel highlightId={highlightId} />
    </div>
  );
}

const HISTORY_TONES: Record<string, VaultTone> = {
  Active: "success",
  Approved: "success",
  Pending: "warning",
  Denied: "neutral",
  Revoked: "neutral",
};

/** Append-only sharing history (grants, blocks, decisions). Global or per item. */
export function GrantHistoryPanel({
  itemRef: ref,
  limit = 200,
  title = "Sharing changes",
  description = "Every share, block and decision, newest first. A record stays after its access is removed.",
}: {
  /** One item's history; without it, the whole vault's. (Not `ref`: React keeps that prop for itself.) */
  itemRef?: VaultRef;
  limit?: number;
  title?: string;
  description?: string;
}) {
  const gateway = useGateway();
  const { projects, loading: projectsLoading, selectedProjectId } = useProject();
  const { data: agentsData, loading: agentsLoading } = useAgentsMonitor();
  const api = useMemo(
    () => createVaultApi(gateway, { projectId: selectedProjectId }),
    [gateway, selectedProjectId],
  );
  const directory = useMemo<VaultPrincipalDirectory>(
    () => ({
      agents: agentsData?.agents ?? [],
      projects,
      agentsReady: agentsData !== null && !agentsLoading,
      projectsReady: !projectsLoading,
    }),
    [agentsData, agentsLoading, projects, projectsLoading],
  );
  const history = useQuery({
    queryKey: ["vault", "access-history", ref?.id ?? "all", selectedProjectId],
    queryFn: () => api.accessHistory(ref, limit),
    staleTime: 3_000,
  });
  const events = history.data ?? [];
  const showSkeleton = useDelayedTrue(history.isPending, LOADER_DELAY_MS);

  return (
    <section aria-label={title} className="space-y-4">
      <SectionHeader
        title={title}
        testId="vault-history-header"
        count={history.isPending || events.length === 0 ? undefined : <SectionCount value={events.length} label={events.length === 1 ? "change" : "changes"} />}
        description={description}
      />
      {history.isPending ? (
        showSkeleton ? <VaultRowsSkeleton rows={3} label="Loading sharing history" /> : null
      ) : history.isError ? (
        <EmptyState
          icon={AlertTriangle}
          title="Couldn't read the sharing history"
          description={errorMessage(history.error)}
          action={(
            <Button type="button" size="sm" variant="outline" className={VAULT_BUTTON_CLASS} disabled={history.isFetching} onClick={() => void history.refetch()}>
              Try again
            </Button>
          )}
        />
      ) : events.length === 0 ? (
        <EmptyState icon={Inbox} title="No sharing changes yet" description="Shares, blocks and decisions on requests show here as they happen." />
      ) : (
        <div className={SECTION_LIST_CLASS}>
          {events.map((event) => {
            const revoked = event.grantId
              ? events.some((candidate) => candidate.type === "grant-revoked" && candidate.grantId === event.grantId)
              : false;
            const requestOutcome = event.requestId
              ? events.find(
                  (candidate) =>
                    candidate.requestId === event.requestId &&
                    (candidate.type === "request-approved" || candidate.type === "request-denied"),
                )
              : undefined;
            const approval = event.grantId
              ? events.find(
                  (candidate) => candidate.type === "request-approved" && candidate.grantId === event.grantId,
                )
              : undefined;
            const requestOrigin = approval?.requestId
              ? events.find(
                  (candidate) => candidate.type === "request-created" && candidate.requestId === approval.requestId,
                )
              : event.type === "request-created"
                ? event
                : undefined;
            const actor = resolveVaultPrincipal(event.actor, directory);
            const target = event.target ? resolveVaultPrincipal(event.target, directory) : undefined;
            const status =
              event.type === "grant-revoked" || revoked
                ? "Revoked"
                : event.type === "grant-created" || event.type === "request-approved"
                  ? "Active"
                  : event.type === "request-denied"
                    ? "Denied"
                    : event.type === "request-created"
                      ? requestOutcome?.type === "request-approved"
                        ? "Approved"
                        : requestOutcome?.type === "request-denied"
                          ? "Denied"
                          : "Pending"
                      : undefined;
            return (
              <div
                key={event.id}
                className={cn("grid gap-x-4 gap-y-2 text-xs sm:grid-cols-[11rem_minmax(0,1fr)_auto] sm:items-start", VAULT_ROW_CLASS)}
              >
                <span className="tabular-nums text-muted-foreground">{formatDate(event.timestamp)}</span>
                <div className="min-w-0 space-y-2 text-muted-foreground">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-sm font-medium text-foreground">{eventLabel(event)}</span>
                    <Link
                      to={`/admin/vault/${encodeURIComponent(event.itemId)}${event.grantId ? `?grant=${encodeURIComponent(event.grantId)}` : ""}`}
                      className={VAULT_LINK_CLASS}
                    >
                      {event.grantId ? "Review access" : "Open item"}
                    </Link>
                    <code className="break-all font-mono" translate="no">vault:{event.itemId}</code>
                  </div>
                  {target ? (
                    <div>
                      <span className="mb-0.5 block font-medium text-foreground">Target</span>
                      <VaultPrincipalIdentity resolution={target} compact />
                    </div>
                  ) : null}
                  {event.actions?.length ? (
                    <p><span className="font-medium text-foreground">Rights:</span> {vaultActionList(event.actions)}</p>
                  ) : null}
                  <div>
                    <span className="mb-0.5 block font-medium text-foreground">Changed by</span>
                    <VaultPrincipalIdentity resolution={actor} compact />
                  </div>
                  {requestOrigin && requestOrigin.id !== event.id ? (
                    <p>
                      <span className="font-medium text-foreground">Requested by:</span>{" "}
                      {resolveVaultPrincipal(requestOrigin.actor, directory).displayName}{" "}
                      <code className="break-all font-mono" translate="no">
                        {resolveVaultPrincipal(requestOrigin.actor, directory).exactId}
                      </code>
                    </p>
                  ) : null}
                  {event.detail ? <p><span className="font-medium text-foreground">Reason:</span> {event.detail}</p> : null}
                </div>
                {status ? (
                  <VaultBadge tone={HISTORY_TONES[status] ?? "neutral"} className="justify-self-start sm:justify-self-end">
                    {status}
                  </VaultBadge>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** Pending-count badge for tab triggers. */
export function PendingBadge({ count }: { count: number }) {
  if (count === 0) return null;
  return <VaultBadge tone="warning" className="ml-1.5 tabular-nums">{count}</VaultBadge>;
}
