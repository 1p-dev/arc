// Run a flow from the Flows pages: the list's Run button, the flow page's Run
// and its menu all start a flow the same way.
//
// - llm-stepped flows have no build: they run inside their chat, which is
//   opened with `autoStart` so the agent starts the flow at once.
// - A build whose Entry Point declares inputs asks for them first (#583), and
//   a refusal while that prompt is open is shown in it, not in a toast (#582).
// - A build compiled before the input schema existed gets the rebuild message
//   instead of a start that would run its trigger branch and do nothing (#584).

import { useCallback, useContext, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { GatewayContext } from "@/gateway/store";
import { useSession } from "@/contexts/SessionContext";
import type { FlowSummary } from "@/hooks/useFlows";
import { EntryPointInputDialog } from "./EntryPointInputDialog";
import {
  buildPredatesInputSchema,
  readEntryPointFields,
  REBUILD_FOR_INPUTS_MESSAGE,
  type EntryPointField,
} from "./entry-point-input";
import { flowKey, isAbsoluteWorkspacePath, toWorkspaceRelative, type FlowBuildSummary } from "./flow-model";
import { flowEditorHref, flowRunHref } from "./flow-links";
import { getWorkspaceRoot, readCachedWorkspaceRoot } from "./workspace-root-cache";

type RunnableFlow = Pick<FlowSummary, "name" | "workspaceId" | "path" | "shape">;

function errorMessage(err: unknown): string | undefined {
  if (!err) return undefined;
  if (typeof err === "string") return err;
  if (typeof err === "object" && "message" in err) return String((err as { message: unknown }).message);
  return String(err);
}

export function useFlowEditorOpener() {
  const gw = useContext(GatewayContext);
  const navigate = useNavigate();
  const { resetChat } = useSession();
  return useCallback(
    (flow: Pick<FlowSummary, "name" | "workspaceId" | "path">, opts?: { autoStart?: boolean }) => {
      const go = (workspaceRoot?: string) => {
        resetChat();
        navigate(flowEditorHref(flow, { ...opts, workspaceRoot }));
      };
      const directRel = toWorkspaceRelative(flow.path);
      if (!isAbsoluteWorkspacePath(directRel)) {
        go();
        return;
      }
      const cached = readCachedWorkspaceRoot(gw, flow.workspaceId);
      if (cached) {
        go(cached.localPath);
        return;
      }
      if (gw && gw.status === "connected" && typeof gw.request === "function") {
        void getWorkspaceRoot(gw, flow.workspaceId).then((workspaceRoot) => {
          go(workspaceRoot);
        });
        return;
      }
      go();
    },
    [gw, navigate, resetChat],
  );
}

export function useFlowRunStarter(options: {
  /** Where the run is started from, recorded on the run's `triggeredBy.ref`. */
  source: string;
  onStarted?: () => void;
}): {
  run: (flow: RunnableFlow, build: FlowBuildSummary | undefined) => void;
  isStarting: (flow: Pick<FlowSummary, "workspaceId" | "name">) => boolean;
  dialog: ReactNode;
} {
  const { source, onStarted } = options;
  const gw = useContext(GatewayContext);
  const navigate = useNavigate();
  const openEditor = useFlowEditorOpener();
  const [starting, setStarting] = useState<Set<string>>(new Set());
  const [prompt, setPrompt] = useState<
    { flow: RunnableFlow; fields: EntryPointField[]; schema: unknown; refusal: string | null } | null
  >(null);

  const mark = useCallback((key: string, busy: boolean) => {
    setStarting((previous) => {
      const next = new Set(previous);
      if (busy) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const start = useCallback(async (flow: RunnableFlow, input: Record<string, unknown>, fromPrompt: boolean) => {
    const key = flowKey(flow);
    mark(key, true);
    try {
      const res = await gw.request("flow.runs.start", {
        workspaceId: flow.workspaceId,
        flowName: flow.name,
        input,
        agentId: "main",
        triggeredBy: { kind: "manual", ref: source },
      });
      if (!res.ok) {
        const message = errorMessage(res.error);
        if (fromPrompt) {
          setPrompt((previous) => (previous ? { ...previous, refusal: message ?? "The run was refused." } : previous));
          return;
        }
        toast.error(message ?? "No accepted build found for this flow");
        return;
      }
      const runId = (res.payload as { run?: { id?: string } } | undefined)?.run?.id;
      setPrompt(null);
      toast.success("Flow run started");
      onStarted?.();
      if (runId) navigate(flowRunHref(runId));
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to start flow run";
      if (fromPrompt) {
        setPrompt((previous) => (previous ? { ...previous, refusal: message } : previous));
        return;
      }
      toast.error(message);
    } finally {
      mark(key, false);
    }
  }, [gw, mark, navigate, onStarted, source]);

  const run = useCallback((flow: RunnableFlow, build: FlowBuildSummary | undefined) => {
    if (flow.shape === "llm-stepped") {
      toast.info("This flow runs in its chat: starting it there");
      openEditor(flow, { autoStart: true });
      return;
    }
    if (build && buildPredatesInputSchema(build)) {
      toast.error(REBUILD_FOR_INPUTS_MESSAGE, { duration: 12_000 });
      return;
    }
    const schema = build?.entryPointInputSchema;
    const fields = readEntryPointFields(schema);
    if (fields) {
      setPrompt({ flow, fields, schema, refusal: null });
      return;
    }
    void start(flow, {}, false);
  }, [openEditor, start]);

  const dialog = prompt ? (
    <EntryPointInputDialog
      open
      flowName={prompt.flow.name}
      fields={prompt.fields}
      schema={prompt.schema}
      busy={starting.has(flowKey(prompt.flow))}
      refusal={prompt.refusal}
      onCancel={() => setPrompt(null)}
      onSubmit={(input) => void start(prompt.flow, input, true)}
    />
  ) : null;

  return {
    run,
    isStarting: (flow) => starting.has(flowKey(flow)),
    dialog,
  };
}
