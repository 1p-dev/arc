import { useCallback, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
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
import { useProject } from "@/contexts/ProjectContext";
import {
  bulkUpdateContextConnections,
  ContextConnectionsRequestError,
  type ContextConnectionsBulkUpdateRequest,
} from "@/gateway/contextConnectionsApi";
import { useGateway } from "@/gateway/hooks";
import { projectsMonitor } from "@/monitors/instances";
import { teamsKeys } from "./team-queries";
import { listNames } from "./team-members";

/**
 * The one confirmation the runtime asks before adding an agent to a project:
 * the agent is sandboxed. It is answered as the Project page's Agents panel
 * answers it (`ProjectContextPanel.tsx`), with the same request and
 * `confirmSandboxTargets: true`, and nothing else: `bulk_update` refuses any
 * request that names `confirmPublicWrite`.
 */
const SANDBOX_CONFIRMATION = "sandbox_target_confirmation_required";

/** An agent to add, with the name the toast gives it. */
export type AgentToAdd = { id: string; name: string };

type Pending = { agents: AgentToAdd[]; request: ContextConnectionsBulkUpdateRequest; messages: string[] };

/** The agents as a toast names them: up to three by name, more by count. */
function agentsWords(agents: readonly AgentToAdd[]): string {
  return agents.length > 3 ? `${agents.length} agents` : listNames(agents.map((agent) => agent.name));
}

/**
 * Adds members' agents to the project on screen, all in the one call the
 * project's own Agents controls make (`context_connections.bulk_update`,
 * "ensure"), so each agent arrives with its main Memory Space and its own
 * Workspace as it would from there. When the runtime asks to confirm a
 * sandboxed agent first (one that has become sandboxed since it joined the
 * team), the same confirmation those controls show is asked, and the call is
 * made again confirmed. Render `dialog` once beside the controls that call `add`.
 */
export function useAddAgentToProject(): {
  add: (agents: readonly AgentToAdd[]) => Promise<void>;
  /** The agents of the call on its way; empty when none is. */
  addingIds: ReadonlySet<string>;
  dialog: ReactNode;
} {
  const gateway = useGateway();
  const queryClient = useQueryClient();
  const { scopeProjectId, selectedProject } = useProject();
  const [addingIds, setAddingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pending, setPending] = useState<Pending | null>(null);
  const project = selectedProject?.name ?? "the project";

  const send = useCallback(
    async (agents: AgentToAdd[], request: ContextConnectionsBulkUpdateRequest) => {
      const words = agentsWords(agents);
      setAddingIds(new Set(agents.map((agent) => agent.id)));
      try {
        const result = await bulkUpdateContextConnections(gateway, request);
        const failures = result.results.filter((item) => item.status === "failed");
        if (result.ok && failures.length === 0) {
          toast.success(`Added ${words} to ${project}`);
        } else {
          // Some went in and some did not: say which went in, with the first refusal's words.
          const refused = new Set(failures.filter((item) => item.entityType === "agent").map((item) => item.entityId));
          const added = failures.length > 0 ? agents.filter((agent) => !refused.has(agent.id)) : [];
          const reason = failures.find((item) => item.message)?.message ?? `Could not add ${words} to ${project}.`;
          toast.error(added.length > 0 ? `Added ${agentsWords(added)} to ${project}. ${reason}` : reason);
        }
        // An answer means the runtime may have changed something, so the page reads again either way.
        await projectsMonitor.refresh().catch(() => undefined);
        void queryClient.invalidateQueries({ queryKey: teamsKeys.all });
      } catch (cause) {
        const confirmations = cause instanceof ContextConnectionsRequestError && !request.confirmSandboxTargets
          ? cause.issues.filter((issue) => issue.code === SANDBOX_CONFIRMATION)
          : [];
        if (confirmations.length > 0) {
          setPending({
            agents,
            request: { ...request, confirmSandboxTargets: true },
            messages: confirmations.map((issue) => issue.message),
          });
          return;
        }
        toast.error(cause instanceof Error ? cause.message : `Could not add ${words} to ${project}.`);
      } finally {
        setAddingIds(new Set());
      }
    },
    [gateway, project, queryClient],
  );

  const add = useCallback(
    async (agents: readonly AgentToAdd[]) => {
      if (!scopeProjectId || addingIds.size > 0 || agents.length === 0) return;
      await send([...agents], {
        project: scopeProjectId,
        agentIds: agents.map((agent) => agent.id),
        membershipAction: "ensure",
      });
    },
    [addingIds, scopeProjectId, send],
  );

  const dialog = (
    <AlertDialog open={pending !== null} onOpenChange={(open) => { if (!open) setPending(null); }}>
      <AlertDialogContent data-assist-surface="Confirm this project change">
        <AlertDialogHeader>
          <AlertDialogTitle>Confirm this project change</AlertDialogTitle>
          <AlertDialogDescription>Review these warnings before updating the project.</AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="space-y-2 text-sm text-muted-foreground">
          {pending?.messages.map((message) => <li key={message}>{message}</li>)}
        </ul>
        <AlertDialogFooter>
          <AlertDialogCancel className="min-h-11">Cancel</AlertDialogCancel>
          <AlertDialogAction
            className="min-h-11"
            onClick={() => {
              const confirmed = pending;
              setPending(null);
              if (confirmed) void send(confirmed.agents, confirmed.request);
            }}
          >
            Confirm project change
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return { add, addingIds, dialog };
}
