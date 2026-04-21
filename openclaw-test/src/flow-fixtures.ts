/**
 * Flow and trigger fixtures for smoke/integration tests.
 *
 * These wrap the `flowdown.*` and `workspace_*` RPCs with the
 * boilerplate that every pipeline test needs: writing a flow file,
 * waiting for a run to reach a status, force-firing a trigger,
 * listing subscriptions, injecting a channel message for event
 * triggers.
 */

import type { GatewayTestClient } from "./gateway-client.js";

export interface TriggerSubscription {
  id: string;
  flowName: string;
  flowPath?: string;
  workspaceId?: string;
  type: "cron" | "poller" | "event" | "webhook";
  state: "draft" | "active" | "disabled";
  fireCount?: number;
  registeredAt?: string;
  lastFiredAt?: string;
  lastRunId?: string;
  lastError?: string;
  nextFireAt?: string | null;
  declaration?: unknown;
  [key: string]: unknown;
}

export interface FlowRun {
  runId: string;
  flowName: string;
  status: "pending" | "running" | "suspended" | "awaiting_child" | "completed" | "failed" | "cancelled";
  [key: string]: unknown;
}

/**
 * Write a `.flow.md` into a workspace and ask the runtime to
 * re-scan so the trigger registry picks up any `## Trigger` block.
 * Returns the flow name (derived from the file path).
 */
export async function createTestFlow(
  client: GatewayTestClient,
  workspaceId: string,
  content: string,
  flowName = `test-flow-${Date.now()}`,
): Promise<{ flowName: string; path: string }> {
  const path = `flows/${flowName}.flow.md`;
  await client.invokeTool("workspace_write_file", { workspaceId, path, content });
  // Invalidate so the registry re-parses and re-registers subscriptions.
  await client.request("flowdown.invalidateFlowIndex", { workspaceId }).catch(() => {
    // Best-effort -- some installs auto-reload on file change.
  });
  return { flowName, path };
}

/** List all trigger subscriptions the runtime currently knows about. */
export async function listTriggerSubscriptions(
  client: GatewayTestClient,
): Promise<TriggerSubscription[]> {
  const result = await client.request<{ subscriptions: TriggerSubscription[] }>(
    "flowdown.triggers.list",
    {},
  );
  return result.subscriptions ?? [];
}

/**
 * Find every subscription registered by a flow. Useful right after
 * `createTestFlow` to get the sub id for `forceFireTrigger` /
 * `setTriggerState`. Pass `type` to filter by primitive.
 */
export async function findSubscriptionsForFlow(
  client: GatewayTestClient,
  flowName: string,
  type?: TriggerSubscription["type"],
): Promise<TriggerSubscription[]> {
  const subs = await listTriggerSubscriptions(client);
  return subs.filter((s) => s.flowName === flowName && (!type || s.type === type));
}

export interface TriggerFireOutcome {
  ok: boolean;
  runId?: string;
  error?: string;
  [key: string]: unknown;
}

/** Force-fire a subscription regardless of state (bypasses scheduler + matcher). */
export async function forceFireTrigger(
  client: GatewayTestClient,
  subId: string,
): Promise<{ outcome: TriggerFireOutcome }> {
  return client.request<{ outcome: TriggerFireOutcome }>("flowdown.triggers.testFire", {
    id: subId,
  });
}

/** Flip a subscription's state (draft/active/disabled). */
export async function setTriggerState(
  client: GatewayTestClient,
  subId: string,
  state: "draft" | "active" | "disabled",
): Promise<void> {
  await client.request("flowdown.triggers.setState", { id: subId, state });
}

/** Kill switch -- disables every subscription system-wide. Use in afterEach to contain runaway test fires. */
export async function killAllTriggers(client: GatewayTestClient): Promise<void> {
  await client.request("flowdown.triggers.killAll", {}).catch(() => {
    // Best-effort
  });
}

/**
 * Dispatch a fake normalised channel message through the event
 * dispatcher. Exercises the matcher + fire path without needing a
 * real channel connection. Requires the `flowdown.dispatch_channel_event`
 * gateway RPC to be registered (added in Phase 2).
 */
export interface DispatchOutcome {
  subscriptionId: string;
  flowName: string;
  matched: boolean;
  fired: boolean;
  runId?: string;
  error?: string;
}

export interface DispatchReport {
  total: number;
  matched: number;
  fired: number;
  outcomes: DispatchOutcome[];
}

export async function dispatchChannelEvent(
  client: GatewayTestClient,
  message: {
    channel: string;
    chatId?: string;
    senderId?: string;
    messageId?: string;
    messageType?: "text" | "photo" | "voice" | "document" | string;
    text?: string;
    accountId?: string;
    raw?: Record<string, unknown>;
  },
): Promise<{ report: DispatchReport }> {
  return client.request("flowdown.dispatch_channel_event", { message });
}

/** Fetch a flow run's current state. */
export async function getFlowRun(client: GatewayTestClient, runId: string): Promise<FlowRun> {
  return client.request<FlowRun>("flowdown.getRun", { runId });
}

/** List flow runs, optionally filtered by flowName / status / workspaceId. */
export async function listFlowRuns(
  client: GatewayTestClient,
  filter: { flowName?: string; status?: FlowRun["status"]; workspaceId?: string; limit?: number } = {},
): Promise<FlowRun[]> {
  const result = await client.request<{ runs: FlowRun[] }>("flowdown.listRuns", filter);
  return result.runs ?? [];
}

/** Append-only event log for a run. Useful for audit-trail assertions. */
export async function getFlowRunEvents(
  client: GatewayTestClient,
  runId: string,
): Promise<Array<{ type: string; at: string; [key: string]: unknown }>> {
  const result = await client.request<{ events: Array<{ type: string; at: string }> }>(
    "flowdown.getRunEvents",
    { runId },
  );
  return result.events ?? [];
}

/** Cancel a flow run. Cascades to child runs per engine semantics. */
export async function cancelFlowRun(client: GatewayTestClient, runId: string, reason?: string): Promise<void> {
  await client.request("flowdown.cancelRun", { runId, reason: reason ?? "test cleanup" });
}

/**
 * Poll the run until it reaches `expectedStatus` (or a terminal
 * status), or until `timeoutMs` elapses. Throws with the last known
 * state on timeout so failures are diagnosable.
 */
export async function waitForFlowRun(
  client: GatewayTestClient,
  runId: string,
  expectedStatus: FlowRun["status"] | FlowRun["status"][],
  timeoutMs = 30_000,
  pollIntervalMs = 250,
): Promise<FlowRun> {
  const targets = Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
  const deadline = Date.now() + timeoutMs;
  let last: FlowRun | null = null;
  while (Date.now() < deadline) {
    last = await getFlowRun(client, runId);
    if (targets.includes(last.status)) return last;
    // Fail fast on a terminal mismatch -- no point waiting for "completed" if the run already "failed".
    const terminal: FlowRun["status"][] = ["completed", "failed", "cancelled"];
    if (terminal.includes(last.status) && !targets.includes(last.status)) {
      throw new Error(
        `Flow run ${runId} reached terminal status '${last.status}' but expected '${targets.join("|")}'`,
      );
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  throw new Error(
    `Flow run ${runId} did not reach '${targets.join("|")}' within ${timeoutMs}ms. Last state: ${JSON.stringify(last)}`,
  );
}

/** Delete a test flow file. Best-effort cleanup. */
export async function deleteTestFlow(
  client: GatewayTestClient,
  workspaceId: string,
  flowName: string,
): Promise<void> {
  const path = `flows/${flowName}.flow.md`;
  try {
    await client.invokeTool("workspace_delete_file", { workspaceId, path });
    await client.request("flowdown.invalidateFlowIndex", { workspaceId }).catch(() => {});
  } catch {
    // Best-effort
  }
}
