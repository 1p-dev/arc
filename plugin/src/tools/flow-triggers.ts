/**
 * Agent-side trigger management tools (the `flow-triggers` toolset).
 *
 * Until this file existed, the LLM had no way to manage flow trigger
 * subscriptions -- the gateway methods were UI-only. The five tools
 * below mirror the gateway methods in `flowTriggerRuntime.ts`, minus
 * `killAll` (deliberately UI-only; too dangerous to automate).
 *
 *   flow_triggers_list             enumerate triggers (filter by flow/ws)
 *   flow_triggers_unregister_flow  DELETE all triggers for a flow
 *   flow_triggers_set_state        pause / resume a trigger by id
 *   flow_triggers_fire        manually fire a trigger
 *   flow_triggers_reregister_flow  re-register triggers for one flow
 *
 * Common use: an operator renames or retires a flow, the old trigger
 * rows linger in `flow_trigger_state` with "recompile and accept the
 * latest source" errors; the agent now has a tool to clean them up
 * without falling back to raw SQLite or the slow tools/invoke path.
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
import { listFlows } from "../flowList.js";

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

export function createFlowTriggersListTool(_workspaceDir: string) {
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
        const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : undefined;
        const flowName    = typeof params.flowName    === "string" ? params.flowName    : undefined;
        const subscriptions = (await getAllFlowTriggerSubscriptions({ workspaceId }))
          .filter((s) => !flowName || s.flowName === flowName);
        return ok({ count: subscriptions.length, subscriptions });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// flow_triggers_unregister_flow  (the DELETE)
// ---------------------------------------------------------------------------

export function createFlowTriggersUnregisterFlowTool(_workspaceDir: string) {
  return {
    name: "flow_triggers_unregister_flow",
    label: "Unregister all triggers for a flow",
    description:
      "DELETE every trigger subscription row for the named flow. Useful when a " +
      "flow has been renamed or retired and the old `flow_trigger_state` rows " +
      "linger with 'recompile and accept' errors. Removes all rows matching " +
      "`flowName` (optionally scoped to a `workspaceId`). Returns the count " +
      "removed. The next compile of the flow will register fresh triggers " +
      "from the manifest -- this tool ONLY removes the existing rows.",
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
        const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : undefined;
        const removed = deleteFlowTriggerStateForFlow({ workspaceId, flowName });
        return ok({ ok: true, flowName, workspaceId: workspaceId ?? null, removed });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// flow_triggers_set_state  (pause / resume)
// ---------------------------------------------------------------------------

export function createFlowTriggersSetStateTool(_workspaceDir: string) {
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

export function createFlowTriggersTestFireTool(_workspaceDir: string) {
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

// ---------------------------------------------------------------------------
// flow_triggers_reregister_flow
// ---------------------------------------------------------------------------

export function createFlowTriggersReregisterFlowTool(_workspaceDir: string) {
  return {
    name: "flow_triggers_reregister_flow",
    label: "Re-register triggers for a flow",
    description:
      "Re-register all triggers for the named flow against the current source. " +
      "Use after editing a flow's `## Trigger` block or fixing a stale trigger " +
      "that says 'The flow source has changed since the accepted build'. " +
      "The new rows reflect the latest source; old rows are replaced.",
    parameters: {
      type: "object",
      required: ["workspaceId", "flowName"],
      properties: {
        workspaceId: { type: "string", description: "Workspace UUID where the flow lives." },
        flowName:    { type: "string", description: "Flow name (kebab-case directory)." },
        state:       { type: "string", enum: ["active", "disabled"], description: "State for the new rows; defaults to 'active'." },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : "";
        const flowName    = typeof params.flowName    === "string" ? params.flowName    : "";
        if (!workspaceId) return err("workspaceId is required");
        if (!flowName)    return err("flowName is required");
        const state: FlowTriggerRuntimeState = params.state == null ? "active" : parseState(params.state);
        const flows = await listFlows({ workspaceId });
        const flow = flows.find((entry) => entry.name === flowName);
        if (!flow) return err("flow_not_found", { workspaceId, flowName });
        const subscriptions = (flow.triggers ?? []).map((subscription) => setFlowTriggerState({ subscription, state }));
        return ok({
          ok: true,
          flowName,
          workspaceId,
          registered: subscriptions.length,
          subscriptions,
          parseError: flow.parseError ?? null,
        });
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    },
  };
}
