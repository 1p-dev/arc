/* eslint-disable react-refresh/only-export-components */
import { useCallback, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import {
  createVaultApi,
  type VaultAccessEvent,
  type VaultAccessRequest,
  type VaultActorRef,
  type VaultRef,
} from "@/gateway/vaultApi";
import { cn } from "@/lib/utils";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatDate(timestamp: number): string {
  return new Date(timestamp).toLocaleString();
}

function actorLabel(actor: VaultActorRef, projectNames: Map<string, string>): string {
  const id = actor.principalId ?? actor.principalType;
  const project = actor.projectId
    ? (projectNames.get(actor.projectId) ?? actor.projectId)
    : undefined;
  return project ? `${id} in ${project}` : id;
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

function actionList(actions: string[]): string {
  return actions.map((action) => ACTION_LABELS[action] ?? action).join(", ");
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
      } catch (error) {
        toast.error(`Couldn't ${decision} the request: ${errorMessage(error)}`);
      } finally {
        setBusyId(null);
      }
    },
    [api, queryClient],
  );

  return { requests, isPending: query.isPending, busyId, decide };
}

/** URL-synced page tabs: `?tab=<name>` (default tab omitted), `?request=` forces the requests tab. */
export function useVaultTab(defaultTab: string, tabs: string[]) {
  const [searchParams, setSearchParams] = useSearchParams();
  const requested = searchParams.get("tab");
  const tab =
    requested && tabs.includes(requested)
      ? requested
      : searchParams.get("request") && tabs.includes("requests")
        ? "requests"
        : defaultTab;
  const setTab = useCallback(
    (next: string) => {
      setSearchParams(
        (previous) => {
          const params = new URLSearchParams(previous);
          if (next === defaultTab) params.delete("tab");
          else params.set("tab", next);
          return params;
        },
        { replace: true },
      );
    },
    [defaultTab, setSearchParams],
  );
  return [tab, setTab] as const;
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
  onDecide: (requestId: string, decision: "approve" | "deny") => void;
  showItemLink?: boolean;
  highlightId?: string | null;
}) {
  const { projects } = useProject();
  const projectNames = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );

  if (isPending) {
    return (
      <div className="flex min-h-24 items-center justify-center text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-label="Loading access requests" />
      </div>
    );
  }
  if (requests.length === 0) {
    return <p className="py-1 text-sm text-muted-foreground">No pending requests.</p>;
  }
  return (
    <div className="divide-y divide-border/40">
      {requests.map((request) => (
        <div
          key={request.id}
          className={cn(
            "flex flex-col gap-2 rounded-r-md border-l-4 py-2.5 pl-3 sm:flex-row sm:items-center sm:justify-between",
            request.effect === "deny"
              ? "border-l-destructive"
              : "border-l-amber-400 dark:border-l-amber-500",
            request.id === highlightId && "rounded-md bg-amber-500/10 px-3",
          )}
        >
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-medium">
                {request.effect === "deny" ? "Block" : "Share with"} {actorLabel(request.target, projectNames)}
              </p>
              {showItemLink ? (
                <Link
                  to={`/manage/vault/${encodeURIComponent(request.itemId)}`}
                  className="text-xs text-brand-icon underline-offset-2 hover:underline"
                >
                  Open item
                </Link>
              ) : null}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Requested by {actorLabel(request.requester, projectNames)} · {formatDate(request.createdAt)}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Asks to {actionList(request.actions)}
              {request.reason ? ` · ${request.reason}` : ""}
            </p>
          </div>
          <div className="flex shrink-0 gap-1">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-9 px-3 text-xs"
              disabled={busyId !== null}
              onClick={() => void onDecide(request.id, "deny")}
            >
              {busyId === `${request.id}:deny` ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <X className="h-3.5 w-3.5" />
              )}
              Deny
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-9 px-3 text-xs"
              disabled={busyId !== null}
              onClick={() => void onDecide(request.id, "approve")}
            >
              {busyId === `${request.id}:approve` ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              Approve
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}

/** Append-only sharing history (grants, blocks, decisions). Global or per item. */
export function GrantHistoryPanel({
  ref,
  limit = 200,
  title = "Sharing changes",
}: {
  ref?: VaultRef;
  limit?: number;
  title?: string;
}) {
  const gateway = useGateway();
  const { projects, selectedProjectId } = useProject();
  const api = useMemo(
    () => createVaultApi(gateway, { projectId: selectedProjectId }),
    [gateway, selectedProjectId],
  );
  const projectNames = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );
  const history = useQuery({
    queryKey: ["vault", "access-history", ref?.id ?? "all", selectedProjectId],
    queryFn: () => api.accessHistory(ref, limit),
    staleTime: 3_000,
  });
  const events = history.data ?? [];

  return (
    <section className="border-t border-border/50 pt-4" aria-label={title}>
      <h3 className="text-sm font-semibold">{title}</h3>
      {history.isPending ? (
        <div className="flex min-h-16 items-center justify-center text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-label="Loading sharing history" />
        </div>
      ) : events.length === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">No sharing changes recorded yet.</p>
      ) : (
        <div className="mt-1 divide-y divide-border/40">
          {events.map((event) => (
            <div
              key={event.id}
              className="grid gap-x-3 gap-y-0.5 py-1.5 text-xs sm:grid-cols-[150px_minmax(0,1fr)]"
            >
              <span className="text-muted-foreground">{formatDate(event.timestamp)}</span>
              <span className="min-w-0 break-words text-muted-foreground">
                <span className="font-medium text-foreground">{eventLabel(event)}</span>
                {event.target ? ` · ${actorLabel(event.target, projectNames)}` : ""}
                {` · by ${actorLabel(event.actor, projectNames)}`}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** Pending-count badge for tab triggers. */
export function PendingBadge({ count }: { count: number }) {
  if (count === 0) return null;
  return <Badge variant="warn" className="ml-1.5">{count}</Badge>;
}
