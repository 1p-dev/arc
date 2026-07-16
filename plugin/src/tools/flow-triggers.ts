/**
 * Agent-side trigger management tools (the `flow-triggers` toolset).
 *
 * Four tools — list, delete-flow, set-state, fire. The previous
 * `flow_triggers_reregister_flow` was removed because accepting a new
 * build does the same thing better (and the delete-then-insert sweep
 * inside registerFlowTriggerStatesForFlow now keeps trigger rows in
 * sync with the accepted manifest automatically). The remaining four
 * tools have distinct verbs that don't collapse to flow_build.
 *
 * `flow_triggers_unregister_flow` is for the operator-driven "delete /
 * retire this flow" case (UI / main agent) — NOT for compile-worker
 * pre-build cleanup, which is now automatic.
 *
 *   flow_triggers_list             enumerate triggers (filter by flow/ws)
 *   flow_triggers_unregister_flow  DELETE all triggers for a flow (retire)
 *   flow_triggers_set_state        pause / resume a trigger by id
 *   flow_triggers_fire             manually fire a trigger
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import {
  deleteFlowTriggerStateForFlow,
  setFlowTriggerState,
  type FlowTriggerRuntimeState,
  type FlowTriggerSubscription,
} from "../flowTriggerRegistry.js";
import {
  getAllFlowTriggerSubscriptions,
  fireCompiledTrigger,
  buildChannelMessageTriggerInput,
} from "../flowTriggerRuntime.js";
import { getLatestSuccessfulFlowBuild } from "../flowBuildRegistry.js";
import {
  listAccessibleWorkspaces,
  requireWorkspaceAccess,
  type WorkspaceCallerContext,
} from "../workspace-access.js";

function parseState(value: unknown): FlowTriggerRuntimeState {
  if (value === "active" || value === "disabled") return value;
  throw new Error(`state must be "active" or "disabled" (got: ${JSON.stringify(value)})`);
}

function ok(payload: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}
function err(message: string, extra?: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: message, ...extra }, null, 2) }] };
}

async function requireSubscription(id: string): Promise<FlowTriggerSubscription> {
  const all = await getAllFlowTriggerSubscriptions();
  const found = all.find((s) => s.id === id);
  if (!found) throw new Error(`trigger subscription not found: ${id}`);
  return found;
}

// ---------------------------------------------------------------------------
// flow_triggers_list
// ---------------------------------------------------------------------------

export function createFlowTriggersListTool(
  _workspaceDir: string,
  context: WorkspaceCallerContext = {},
) {
  return {
    name: "flow_triggers_list",
    label: "List flow triggers",
    description:
      "List all registered flow trigger subscriptions (cron, event, webhook, etc.). " +
      "Optional filters by `workspaceId` and `flowName`. Use this before " +
      "unregister / set-state / test-fire to find the trigger id.",
    parameters: {
      type: "object",
      properties: {
        workspaceId: { type: "string", description: "Filter by workspace UUID." },
        flowName:    { type: "string", description: "Filter by flow name (kebab-case directory name)." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const requestedWorkspaceId = typeof params.workspaceId === "string"
          ? params.workspaceId.trim() || undefined
          : undefined;
        const workspaceId = requestedWorkspaceId
          ? (await requireWorkspaceAccess(requestedWorkspaceId, context, "use")).workspace.id
          : undefined;
        const flowName    = typeof params.flowName    === "string" ? params.flowName    : undefined;
        const allowedWorkspaceIds = workspaceId
          ? new Set([workspaceId])
          : new Set((await listAccessibleWorkspaces(context)).map(({ workspace }) => workspace.id));
        const subscriptions = (await getAllFlowTriggerSubscriptions({ workspaceId }))
          .filter((s) => allowedWorkspaceIds.has(s.workspaceId) && (!flowName || s.flowName === flowName));
        return ok({ count: subscriptions.length, subscriptions });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// flow_triggers_unregister_flow  (DELETE — operator retires a flow)
// ---------------------------------------------------------------------------

export function createFlowTriggersUnregisterFlowTool(
  _workspaceDir: string,
  context: WorkspaceCallerContext = {},
) {
  return {
    name: "flow_triggers_unregister_flow",
    label: "Unregister all triggers for a flow",
    description:
      "DELETE every trigger subscription row for the named flow. Use this when the operator " +
      "RETIRES or DELETES a flow and no future flow_build will accept it (an accepted build " +
      "auto-cleans stale rows for its own flow, so you do not need this tool before a recompile). " +
      "Returns the count removed.",
    parameters: {
      type: "object",
      required: ["flowName"],
      properties: {
        flowName:    { type: "string", description: "Flow name (kebab-case directory name)." },
        workspaceId: { type: "string", description: "Optional: scope deletion to one workspace. Omit to remove rows across all workspaces (rarely what you want)." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const flowName = typeof params.flowName === "string" ? params.flowName : "";
        if (!flowName) return err("flowName is required");
        const requestedWorkspaceId = typeof params.workspaceId === "string"
          ? params.workspaceId.trim() || undefined
          : undefined;
        if (requestedWorkspaceId) {
          const workspaceId = (await requireWorkspaceAccess(
            requestedWorkspaceId,
            context,
            "manage",
          )).workspace.id;
          const removed = deleteFlowTriggerStateForFlow({ workspaceId, flowName });
          return ok({ ok: true, flowName, workspaceId, removed });
        }

        const allowedWorkspaceIds = new Set(
          (await listAccessibleWorkspaces(context))
            .filter(({ access }) => access.manage)
            .map(({ workspace }) => workspace.id),
        );
        const workspaceIds = [...new Set(
          (await getAllFlowTriggerSubscriptions())
            .filter((subscription) =>
              subscription.flowName === flowName &&
              allowedWorkspaceIds.has(subscription.workspaceId))
            .map((subscription) => subscription.workspaceId),
        )];
        const removed = workspaceIds.reduce(
          (count, workspaceId) => count + deleteFlowTriggerStateForFlow({ workspaceId, flowName }),
          0,
        );
        return ok({ ok: true, flowName, workspaceId: null, workspaceIds, removed });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// flow_triggers_set_state  (pause / resume)
// ---------------------------------------------------------------------------

export function createFlowTriggersSetStateTool(
  _workspaceDir: string,
  context: WorkspaceCallerContext = {},
) {
  return {
    name: "flow_triggers_set_state",
    label: "Set flow trigger state",
    description:
      "Pause or resume a trigger by id without deleting it. `state` must be " +
      "'active' (re-enable) or 'disabled' (pause -- the dispatcher will not " +
      "fire it). Find the id via `flow_triggers_list` first.",
    parameters: {
      type: "object",
      required: ["id", "state"],
      properties: {
        id:    { type: "string", description: "Trigger subscription id (e.g. flow_trigger_8588652c8...)." },
        state: { type: "string", enum: ["active", "disabled"], description: "Target state." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const id = typeof params.id === "string" ? params.id : "";
        if (!id) return err("id is required");
        const state = parseState(params.state);
        const subscription = await requireSubscription(id);
        await requireWorkspaceAccess(subscription.workspaceId, context, "manage");
        // Activating a trigger whose flow has no accepted build arms a
        // schedule that fires into the void on every slot (the dispatcher
        // fails each fire until someone recompiles). Refuse up front --
        // flow_build re-registers the flow's triggers active once a build
        // is accepted, so the fix is a compile, not this tool.
        if (state === "active") {
          const build = getLatestSuccessfulFlowBuild({
            workspaceId: subscription.workspaceId,
            flowName: subscription.flowName,
          });
          if (!build) {
            return err(
              `cannot activate: flow '${subscription.flowName}' has no accepted compiled build, so every fire would fail. Compile and accept it (flow_build) -- that re-registers its triggers as active automatically.`,
            );
          }
          if (!build.artifactAvailable) {
            return err(
              `cannot activate: accepted build ${build.id} for flow '${subscription.flowName}' no longer has artifact files on disk. Recompile the flow (flow_build).`,
            );
          }
        }
        const next = setFlowTriggerState({ subscription, state });
        return ok({ ok: true, subscription: next });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// flow_triggers_fire
// ---------------------------------------------------------------------------

export function createFlowTriggersTestFireTool(
  _workspaceDir: string,
  context: WorkspaceCallerContext = {},
) {
  return {
    name: "flow_triggers_fire",
    label: "Manually fire a flow trigger",
    description:
      "Fire a trigger immediately without waiting for its natural condition " +
      "(cron tick, inbound webhook, channel message). Useful for smoke-testing " +
      "after a compile or after pausing/resuming. For channel.message triggers " +
      "pass `message: {channel, accountId, senderId, messageType, text, ...}` — " +
      "the raw inbound shape — and the runtime canonicalises it the same way " +
      "real inbound is canonicalised. `payload` is the lower-level form for " +
      "non-channel triggers (cron, webhook); for channel triggers, payloads " +
      "in legacy shapes are auto-normalised.",
    parameters: {
      type: "object",
      required: ["id"],
      properties: {
        id:      { type: "string", description: "Trigger subscription id." },
        message: { type: "object", description: "Raw channel-message inbound (preferred for channel.message triggers). Shape: {channel, accountId, senderId, messageType, text, subject?, from?, ...}." },
        payload: { type: "object", description: "Pre-built payload (for non-channel triggers, or legacy callers). Channel-shaped payloads are auto-normalised." },
        agentId: { type: "string", description: "Optional agent id to attribute the fire to." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      // fireCompiledTrigger needs the plugin api -- bound at registration time
      // via FIRE_API_REF (see bindFireApi below).
      try {
        const id = typeof params.id === "string" ? params.id : "";
        if (!id) return err("id is required");
        const subscription = await requireSubscription(id);
        await requireWorkspaceAccess(subscription.workspaceId, context, "manage");
        const api = FIRE_API_REF.current;
        if (!api) return err("fire_api_unbound -- plugin api not set; cannot fire triggers from this context");
        // For channel triggers, pass `message: <raw inbound>` — the runtime
        // canonicalises via buildChannelMessageTriggerInput so the artifact
        // sees the same shape it sees on real inbound. For non-channel
        // triggers (cron, webhook), pass `payload` directly.
        let payload: Record<string, unknown> = {};
        if (params.message && typeof params.message === "object") {
          payload = buildChannelMessageTriggerInput(params.message as Record<string, unknown>);
        } else if (params.payload && typeof params.payload === "object") {
          payload = params.payload as Record<string, unknown>;
        }
        const outcome = await fireCompiledTrigger(api, subscription, {
          reason: "test_fire",
          payload,
          agentId: typeof params.agentId === "string" ? params.agentId : undefined,
        });
        return ok({ ok: true, outcome });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// fireCompiledTrigger needs the plugin api. Tool execute() doesn't receive
// the api directly, so we stash a reference at registration time. Single
// process / single plugin instance, so a module-level ref is fine.
const FIRE_API_REF: { current: OpenClawPluginApi | null } = { current: null };
export function bindFireApi(api: OpenClawPluginApi) {
  FIRE_API_REF.current = api;
}
