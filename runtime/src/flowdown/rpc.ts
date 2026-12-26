import { relativeWithin } from "../canon/paths.js";
import { isOwnerOperatorCaller } from "../gateway/server-methods/agent-config-writer.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { workspaceGet } from "../workspaces/manager.js";
import { deleteFlow, FlowDeleteError } from "./delete.js";
import {
  resolveFlow as flowResolverResolve,
  invalidateWorkspaceIndex as flowResolverInvalidate,
} from "./lib/resolver.js";
import { listFlows as flowListFlows } from "./list.js";
import {
  maskFlowEventForResponse,
  maskFlowRunForResponse,
  maskFlowRunTreeForResponse,
  maskFlowTriggerForResponse,
} from "./runtime/artifact-response-mask.js";
import { stopArtifactRun } from "./runtime/artifact-runner.js";
import {
  countRuns as flowCountRuns,
  getRun as flowGetRun,
  getRunTree as flowGetRunTree,
  listEvents as flowListEvents,
  listRuns as flowListRuns,
} from "./store/runs.js";

/**
 * The host's method registrar, narrowed to the one call this module makes.
 *
 * It took `PlayerOnePluginApi` in the plugin, which the runtime cannot import --
 * that is the plugin's own entry type, and depending on it here would point the
 * arrow backwards. Structural typing keeps the call site in `plugin/index.ts`
 * byte-identical: the plugin api satisfies this shape already. Same narrowing
 * as `agents/skills/rpc.ts` and `agents/prompt-config/rpc.ts`.
 */
export interface FlowdownUiRpcHost {
  registerGatewayMethod: (
    method: string,
    handler: (ctx: {
      params?: Record<string, unknown>;
      respond: (ok: boolean, data: unknown) => void;
      client?: GatewayClient | null;
    }) => Promise<void> | void,
  ) => void;
}

/**
 * Register the UI-facing `flowdown.*` and `provider.test` runtime methods.
 * Two distinct concerns share this surface:
 *   - Flow runtime introspection (getRun / getRunEvents / getRunTree /
 *     listRuns / cancelRun) — read-side helpers the operator UI uses to
 *     observe in-flight and historical flow runs
 *   - Flow source navigation (listFlows / resolveFlow /
 *     invalidateFlowIndex) — used by the visualiser to map a flow name
 *     to a concrete file on disk
 *   - provider.test — a keyless CORS-avoiding endpoint probe. Authenticated
 *     provider checks use providers.discover with a native vault reference.
 *
 * The two v1-interpreter entry points (startRun / respondToWait) are
 * intentionally retained as 410-style "this system is disabled" stubs so
 * older UI bundles surface a useful message instead of a missing-method
 * error. v2 is the runtime everyone actually uses now.
 */
export function registerFlowdownUiRpcs(api: FlowdownUiRpcHost): void {
  api.registerGatewayMethod("flowdown.startRun", async ({ params, respond }: any) => {
    const flowName = typeof params?.flowName === "string" ? params.flowName : "";
    respond(false, {
      error: "flowdown_v1_disabled",
      message: [
        "This system has been disabled. We're now using the new Flowdown v2 compiled-artifact runtime.",
        flowName ? `Requested flow: ${flowName}.` : null,
        "Compile the FLOW.md through a managed Flowdown compile job, then start the accepted artifact with flow.runs.start.",
      ]
        .filter(Boolean)
        .join(" "),
    });
  });
  api.registerGatewayMethod("flowdown.getRun", async ({ params, respond }: any) => {
    const run = flowGetRun(params?.runId);
    if (!run) {
      return respond(false, { error: "not_found" });
    }
    respond(true, { run: maskFlowRunForResponse(run) });
  });
  api.registerGatewayMethod("flowdown.getRunEvents", async ({ params, respond }: any) => {
    const events = flowListEvents({
      runId: params?.runId,
      limit: typeof params?.limit === "number" ? params.limit : undefined,
    });
    respond(true, { events: events.map(maskFlowEventForResponse) });
  });
  api.registerGatewayMethod("flowdown.getRunTree", async ({ params, respond }: any) => {
    const tree = flowGetRunTree(params?.runId);
    respond(true, maskFlowRunTreeForResponse(tree));
  });
  api.registerGatewayMethod("flowdown.listRuns", async ({ params, respond }: any) => {
    const filter = {
      workspaceId: params?.workspaceId,
      status: params?.status,
    };
    const runs = flowListRuns({
      ...filter,
      limit: typeof params?.limit === "number" ? params.limit : undefined,
      offset: typeof params?.offset === "number" ? params.offset : undefined,
    });
    const total = flowCountRuns(filter);
    respond(true, { runs: runs.map(maskFlowRunForResponse), total });
  });
  api.registerGatewayMethod("flowdown.respondToWait", async ({ params: _params, respond }: any) => {
    respond(false, {
      error: "flowdown_interpreter_removed",
      message: "Flowdown v1 operator waits were removed. Compiled artifacts must use the Flowdown v2 runtime API.",
    });
  });
  api.registerGatewayMethod("flowdown.cancelRun", async ({ params, respond, client }: any) => {
    if (client && (!isOwnerOperatorCaller(client) || client.internal?.apiKeyCaller)) {
      return respond(false, {
        error: "owner_only",
        message: "Only an owner connection may cancel flow runs.",
      });
    }
    try {
      const run = await stopArtifactRun(params?.runId, params?.reason ?? "cancelled_by_operator");
      respond(true, { cancelled: true, run: run ? maskFlowRunForResponse(run) : run });
    } catch (e: any) {
      respond(false, { error: "cancel_failed", message: e?.message ?? String(e) });
    }
  });

  // --- Flow definitions (walks workspace flows/ dirs + joins triggers) ---

  api.registerGatewayMethod("flowdown.listFlows", async ({ params, respond }: any) => {
    try {
      const flows = (
        await flowListFlows({
          workspaceId: typeof params?.workspaceId === "string" ? params.workspaceId : undefined,
        })
      ).map((flow) => {
        if (!Array.isArray(flow.triggers) || flow.triggers.length === 0) {
          return flow;
        }
        const maskedTriggers = flow.triggers.map(maskFlowTriggerForResponse);
        const changed = maskedTriggers.some((trigger, index) => trigger !== flow.triggers[index]);
        return changed ? { ...flow, triggers: maskedTriggers } : flow;
      });
      respond(true, { flows });
    } catch (e: any) {
      respond(false, { error: "list_flows_failed", message: e?.message ?? String(e) });
    }
  });

  // Delete a flow: its folder under flows/, its triggers and its project links;
  // builds are retired and run history stays (flowdown/delete.ts). Strict about arguments,
  // like every destructive verb here since #548: a key it does not know is
  // refused rather than ignored, and the folder is never taken from the caller.
  //
  // Params: { workspaceId: string, flowName: string }
  api.registerGatewayMethod("flowdown.deleteFlow", async ({ params, respond, client }: any) => {
    if (client && (!isOwnerOperatorCaller(client) || client.internal?.apiKeyCaller)) {
      return respond(false, {
        error: "owner_only",
        message: "Only an owner connection may delete flows.",
      });
    }
    const workspaceId = params?.workspaceId;
    const flowName = params?.flowName;
    const unknown = Object.keys(params ?? {}).filter((key) => key !== "workspaceId" && key !== "flowName");
    if (unknown.length > 0) {
      return respond(false, {
        error: "unknown_params",
        message: `flowdown.deleteFlow takes workspaceId and flowName only; it does not understand ${unknown.join(", ")}. Nothing was deleted.`,
      });
    }
    if (typeof workspaceId !== "string" || !workspaceId.trim()) {
      return respond(false, { error: "missing_workspace_id" });
    }
    if (typeof flowName !== "string" || !flowName.trim()) {
      return respond(false, { error: "missing_flow_name" });
    }
    try {
      const result = await deleteFlow({ workspaceId, flowName });
      respond(true, { deleted: true, ...result });
    } catch (e: any) {
      // A refusal's sentence is written for the operator. Anything else may
      // be a filesystem error carrying the host's absolute path, so only the
      // files layer's own codes pass through.
      const message =
        e instanceof FlowDeleteError
          ? e.message
          : typeof e?.message === "string" && /^workspace_[a-z_]+$/.test(e.message)
            ? e.message
            : "The flow's folder could not be deleted.";
      respond(false, { error: e instanceof FlowDeleteError ? e.code : "delete_flow_failed", message });
    }
  });

  // Resolve a flow name (or workspace-relative path) to a concrete file
  // using the same registry the engine uses at runtime. This is what the
  // visualiser calls when the operator clicks a RUN FLOW chip -- without
  // it the UI was guessing by filesystem convention and breaking for any
  // non-flat layout.
  //
  // Params: { workspaceId: string, name: string }
  // Response on success: { path, name, filename, modifiedAt, workspaceId }
  //   where `path` is workspace-relative (e.g. "flows/handle-new-enquiry.flow.md")
  //   so the UI can pass it straight to openFlowdown / pushFlowdownSubflow.
  api.registerGatewayMethod("flowdown.resolveFlow", async ({ params, respond }: any) => {
    const workspaceId = params?.workspaceId as string | undefined;
    const name = params?.name as string | undefined;
    if (!workspaceId) {
      return respond(false, { error: "missing_workspace_id" });
    }
    if (!name) {
      return respond(false, { error: "missing_name" });
    }
    try {
      const ws = await workspaceGet(workspaceId);
      if (!ws?.localPath) {
        return respond(false, {
          error: "workspace_not_found",
          message: `No local path for workspace ${workspaceId}`,
        });
      }
      const entry = flowResolverResolve(name, {
        workspaceLocalPath: ws.localPath,
        workspaceId,
      });
      if (!entry) {
        return respond(false, {
          error: "flow_not_found",
          message: `No flow "${name}" in workspace ${ws.name || workspaceId}. Check that it exists under flows/ and its "# Flow:" header matches.`,
        });
      }
      // Return the path as workspace-relative so the UI can use it with
      // openFlowdown / pushFlowdownSubflow (which take relative paths).
      // Through the canon API: the root is the PERSISTED `workspaces.localPath`
      // and `entry.path` comes from the flow resolver's own index. Raw, a
      // spelling mismatch fell back to `entry.filename`, dropping the
      // `flows/<dir>/` prefix, and the UI opened the wrong file.
      const abs = entry.path.replace(/\\/g, "/");
      const root = ws.localPath.replace(/\\/g, "/").replace(/\/+$/, "");
      const matched = relativeWithin(root, abs);
      const relative = matched ? matched.replace(/\\/g, "/") : entry.filename;
      respond(true, {
        workspaceId,
        name: entry.name,
        filename: entry.filename,
        path: relative,
        absolutePath: abs,
        modifiedAt: entry.modifiedAt,
      });
    } catch (e: any) {
      respond(false, { error: "resolve_failed", message: e?.message ?? String(e) });
    }
  });

  // Proxy a keyless provider connection test from the UI (avoids CORS).
  api.registerGatewayMethod("provider.test", async ({ params, respond, client }: any) => {
    if (client && (!isOwnerOperatorCaller(client) || client.internal?.apiKeyCaller)) {
      return respond(false, {
        error: "owner_only",
        message: "Only an owner connection may test provider endpoints.",
      });
    }
    const { url, body, method: httpMethod } = params ?? {};
    if (!url) {
      return respond(false, { error: "missing_params", message: "url required" });
    }
    if (params?.authKey !== undefined || params?.apiKey !== undefined || params?.token !== undefined) {
      return respond(false, {
        error: "raw_credential_rejected",
        message: "Raw provider credentials are forbidden. Use providers.discover with credentialRef.",
      });
    }
    try {
      const headers: Record<string, string> = {};
      const isPost = body !== undefined && body !== null;
      if (isPost) {
        headers["Content-Type"] = "application/json";
      }
      const res = await fetch(url, {
        method: httpMethod ?? (isPost ? "POST" : "GET"),
        headers,
        body: isPost ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(60_000),
      });
      const text = await res.text();
      if (!res.ok) {
        let errMsg = `${res.status} ${res.statusText}`;
        try {
          const j = JSON.parse(text);
          errMsg = j.error?.message || j.error || errMsg;
        } catch {}
        return respond(false, { error: "provider_error", message: errMsg });
      }
      respond(true, { data: JSON.parse(text) });
    } catch (e: any) {
      respond(false, { error: "fetch_failed", message: e?.message ?? String(e) });
    }
  });

  // Drop the flow registry cache for a workspace (e.g. after the LLM
  // writes a new flow file). The resolver already has a 60s TTL so this
  // is only needed for immediate visibility.
  api.registerGatewayMethod("flowdown.invalidateFlowIndex", async ({ params, respond, client }: any) => {
    if (client && (!isOwnerOperatorCaller(client) || client.internal?.apiKeyCaller)) {
      return respond(false, {
        error: "owner_only",
        message: "Only an owner connection may invalidate the flow index.",
      });
    }
    const workspaceId = params?.workspaceId as string | undefined;
    if (!workspaceId) {
      return respond(false, { error: "missing_workspace_id" });
    }
    flowResolverInvalidate(workspaceId);
    respond(true, { ok: true });
  });
}
