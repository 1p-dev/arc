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

/**
 * The one confirmation the runtime asks before adding an agent to a project:
 * the agent is sandboxed. It is answered as the Project page's Agents panel
 * answers it (`ProjectContextPanel.tsx`), with the same request and
 * `confirmSandboxTargets: true`, and nothing else: `bulk_update` refuses any
 * request that names `confirmPublicWrite`.
 */
const SANDBOX_CONFIRMATION = "sandbox_target_confirmation_required";

type Pending = { agentId: string; name: string; request: ContextConnectionsBulkUpdateRequest; messages: string[] };

/**
 * Adds a member's agent to the project on screen, with the one call the
 * project's own Agents controls make (`context_connections.bulk_update`,
 * "ensure"), so the agent arrives with its Memory Space and Workspace as it
 * would from there. When the runtime asks to confirm a sandboxed agent first
 * (one that has become sandboxed since it joined the team), the same
 * confirmation those controls show is asked, and the call is made again
 * confirmed. Render `dialog` once beside the controls that call `add`.
 */
export function useAddAgentToProject(): {
  add: (agentId: string, name: string) => Promise<void>;
  addingId: string | null;
  dialog: ReactNode;
} {
  const gateway = useGateway();
  const queryClient = useQueryClient();
  const { scopeProjectId, selectedProject } = useProject();
  const [addingId, setAddingId] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);

  const send = useCallback(
    async (agentId: string, name: string, request: ContextConnectionsBulkUpdateRequest) => {
      setAddingId(agentId);
      try {
        const result = await bulkUpdateContextConnections(gateway, request);
        const failed = result.results.find((item) => item.status === "failed");
        if (!result.ok || failed) throw new Error(failed?.message ?? `Could not add ${name} to the project.`);
        toast.success(`Added ${name} to ${selectedProject?.name ?? "the project"}`);
        await projectsMonitor.refresh().catch(() => undefined);
        void queryClient.invalidateQueries({ queryKey: teamsKeys.all });
      } catch (cause) {
        const confirmations = cause instanceof ContextConnectionsRequestError && !request.confirmSandboxTargets
          ? cause.issues.filter((issue) => issue.code === SANDBOX_CONFIRMATION)
          : [];
        if (confirmations.length > 0) {
          setPending({
            agentId,
            name,
            request: { ...request, confirmSandboxTargets: true },
            messages: confirmations.map((issue) => issue.message),
          });
          return;
        }
        toast.error(cause instanceof Error ? cause.message : `Could not add ${name} to the project.`);
      } finally {
        setAddingId(null);
      }
    },
    [gateway, queryClient, selectedProject?.name],
  );

  const add = useCallback(
    async (agentId: string, name: string) => {
      if (!scopeProjectId || addingId) return;
      await send(agentId, name, { project: scopeProjectId, agentIds: [agentId], membershipAction: "ensure" });
    },
    [addingId, scopeProjectId, send],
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
              if (confirmed) void send(confirmed.agentId, confirmed.name, confirmed.request);
            }}
          >
            Confirm project change
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return { add, addingId, dialog };
}
