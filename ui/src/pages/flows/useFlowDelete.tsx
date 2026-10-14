import { useCallback, useContext, useState, type ReactNode } from "react";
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
import { GatewayContext } from "@/gateway/store";
import { deleteFlow, type FlowSummary } from "@/hooks/useFlows";

/** The folder a flow lives in, as the operator sees it under flows/. */
export function flowFolderLabel(flow: Pick<FlowSummary, "path">): string {
  const parts = flow.path.split(/[\\/]/).filter(Boolean);
  return parts.length >= 2 ? `flows/${parts[parts.length - 2]}` : "flows";
}

/**
 * One confirm-and-delete for a flow, shared by the Library's row menu and the
 * flow's own page so both ask the same question in the same words. The
 * confirmation names the flow and its folder, says what goes and what stays,
 * and that it cannot be undone. `onDeleted` decides where the operator lands.
 */
export function useFlowDelete({ onDeleted }: { onDeleted: (flow: FlowSummary) => void }): {
  requestDelete: (flow: FlowSummary) => void;
  isDeleting: (flow: FlowSummary) => boolean;
  dialog: ReactNode;
} {
  const gw = useContext(GatewayContext);
  const [pending, setPending] = useState<FlowSummary | null>(null);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const keyOf = (flow: FlowSummary) => `${flow.workspaceId}::${flow.name}`;

  const confirm = useCallback(async (flow: FlowSummary) => {
    setDeletingKey(keyOf(flow));
    try {
      const result = await deleteFlow(gw, flow);
      if (result.ok) {
        toast.success(`Deleted "${flow.name}"`, result.warnings?.length
          ? { description: `Some clean-up did not finish: ${result.warnings.join("; ")}` }
          : undefined);
        onDeleted(flow);
      } else {
        toast.error(`Couldn't delete "${flow.name}"`, { description: result.error });
      }
    } finally {
      setDeletingKey(null);
    }
  }, [gw, onDeleted]);

  const dialog = (
    <AlertDialog open={pending !== null} onOpenChange={(open) => { if (!open) setPending(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{pending ? `Delete "${pending.name}"?` : "Delete flow?"}</AlertDialogTitle>
          <AlertDialogDescription>
            This deletes {pending ? flowFolderLabel(pending) : "the flow's folder"} with its FLOW.md and the
            files beside it, and turns off its triggers so it no longer starts. Its past runs stay in the run
            history. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            onClick={() => {
              const flow = pending;
              setPending(null);
              if (flow) void confirm(flow);
            }}
          >
            Delete flow
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return {
    requestDelete: setPending,
    isDeleting: (flow) => deletingKey === keyOf(flow),
    dialog,
  };
}
