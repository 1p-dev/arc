/**
 * Flow administration tools for agents.
 *
 * Two tools, one read / one write, covering the operator-grade flow
 * and trigger management the Flows / Triggers UI exposes:
 *
 *   - list_flows      -- read: every flow the runtime knows about
 *                        + its registered trigger subscriptions.
 *   - flow_triggers   -- write: enable / disable / test-fire a
 *                        subscription, or disable all (kill switch).
 *
 * These let an agent answer "what's scheduled?", "why isn't my flow
 * firing?", and "turn X off for 5 minutes while I debug" without the
 * operator having to open the UI.
 */

import { listFlows, type FlowSummary } from "../flowList.js";
import {
  getTriggerRegistry,
  getCronScheduler,
  getPollScheduler,
  getEventDispatcher,
} from "../triggerBoot.js";
import type { NormalisedChannelMessage } from "../../../flowdown/lib/triggers/eventMatcher.js";

// ---------------------------------------------------------------------------
// list_flows
// ---------------------------------------------------------------------------

export const ListFlowsInput = {
  type: "object",
  properties: {
    workspaceId: {
      type: "string",
      description: "Optional: restrict to one workspace id. Omit to see every workspace.",
    },
    withSteps: {
      type: "boolean",
      description:
        "Default false. When true, include each flow's step names plus their "
        + "RUN FLOW / RUN SKILL / RUN JOB references so the agent can see "
        + "what downstream work a trigger kicks off.",
    },
  },
};

export function createListFlowsTool() {
  return {
    name: "list_flows",
    label: "List flows",
    description:
      "Enumerate every Flowdown flow the runtime knows about across all "
      + "workspaces, with their registered trigger subscriptions "
      + "(cron / poller / event) and fire statistics. Use this to answer "
      + "'what's scheduled', 'which flows exist', or 'what cron is "
      + "firing that daily report'. Read-only -- use flow_triggers to "
      + "change state.",
    parameters: ListFlowsInput,
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const flows = await listFlows({
          workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
        });
        const withSteps = params.withSteps === true;
        const payload = withSteps ? flows : flows.map(slim);
        return ok({ count: flows.length, flows: payload });
      } catch (e) {
        return err("list_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

function slim(f: FlowSummary) {
  return {
    name: f.name,
    description: f.description,
    path: f.path,
    workspaceId: f.workspaceId,
    workspaceName: f.workspaceName,
    stepCount: f.stepCount,
    triggers: f.triggers,
    unregisteredTriggerCount: f.unregisteredTriggerCount,
    ...(f.parseError ? { parseError: f.parseError } : {}),
  };
}

// ---------------------------------------------------------------------------
// flow_triggers
// ---------------------------------------------------------------------------

export const FlowTriggersInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["enable", "disable", "draft", "test_fire", "kill_all"],
      description:
        "enable: set subscription to active (requires id). "
        + "disable: stop firing without unregistering (requires id). "
        + "draft: same as disable but marks the subscription as still in authoring (requires id). "
        + "test_fire: force-fire regardless of current state for debugging (requires id). "
        + "kill_all: disable EVERY subscription system-wide. Incident-response kill switch, no id.",
    },
    id: {
      type: "string",
      description: "Subscription id from list_flows -> triggers[].subscriptionId. Required for every action except kill_all.",
    },
  },
};

export function createFlowTriggersTool() {
  return {
    name: "flow_triggers",
    label: "Manage flow triggers",
    description:
      "Change the state of one Flowdown trigger subscription, or kill "
      + "every subscription at once. Subscription ids come from list_flows. "
      + "Use this to pause a misbehaving cron, re-enable it after a fix, "
      + "or force-fire for debugging. kill_all is the incident-response "
      + "stop button -- disables every trigger in every workspace.",
    parameters: FlowTriggersInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const action = params.action as string;
      const id = typeof params.id === "string" ? params.id : undefined;
      const reg = getTriggerRegistry();
      if (!reg) return err("triggers_not_ready", "Trigger registry is not initialised yet.");

      try {
        switch (action) {
          case "enable": return setState(id, "active");
          case "disable": return setState(id, "disabled");
          case "draft": return setState(id, "draft");
          case "test_fire": return await testFire(id);
          case "kill_all": return killAll();
          default: return err("invalid_action", `Unknown action: ${action}`);
        }
      } catch (e) {
        return err("action_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

function setState(id: string | undefined, state: "active" | "disabled" | "draft") {
  if (!id) return err("missing_id", "id is required for this action.");
  const reg = getTriggerRegistry()!;
  const applied = reg.setState(id, state);
  if (!applied) return err("subscription_not_found", `No subscription with id ${id}.`);
  return ok({ id, state: applied });
}

function killAll() {
  const reg = getTriggerRegistry()!;
  const before = reg.listSubscriptions().length;
  reg.disableAll();
  getCronScheduler()?.cancelAll();
  getPollScheduler()?.cancelAll();
  return ok({ disabled: before });
}

async function testFire(id: string | undefined) {
  if (!id) return err("missing_id", "id is required for test_fire.");
  const reg = getTriggerRegistry()!;
  const sub = reg.getSubscription(id);
  if (!sub) return err("subscription_not_found", `No subscription with id ${id}.`);

  const prev = sub.state;
  if (prev !== "active") reg.setState(id, "active");
  try {
    if (sub.declaration.type === "event") {
      const dispatcher = getEventDispatcher();
      if (!dispatcher) return err("event_dispatcher_not_ready", "Event dispatcher is not initialised.");
      const filter = (sub.declaration.raw.filter as Record<string, unknown> | undefined) ?? {};
      const synth: NormalisedChannelMessage = {
        channel: (typeof filter.channel === "string" && filter.channel !== "*") ? filter.channel : "testfire",
        accountId: typeof filter.accountId === "string" ? filter.accountId : "testfire",
        chatId: typeof filter.chatId === "string" ? filter.chatId : "testfire-chat",
        senderId: Array.isArray(filter.from) && filter.from.length > 0 ? String(filter.from[0]) : "testfire-sender",
        messageType: typeof filter.messageType === "string" ? filter.messageType : "text",
        text: "flow_triggers test_fire",
      };
      await dispatcher.dispatchChannelMessage(synth);
      return ok({ id, fired: true, via: "event" });
    }
    await reg.fire(sub.id, { firedAt: Date.now(), payload: { testFire: true } });
    return ok({ id, fired: true, via: sub.declaration.type });
  } finally {
    if (prev !== "active") reg.setState(id, prev);
  }
}

// ---------------------------------------------------------------------------
// Tool-result helpers (mirror flow-step.ts)
// ---------------------------------------------------------------------------

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function err(code: string, message: string) {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message }) }] };
}
