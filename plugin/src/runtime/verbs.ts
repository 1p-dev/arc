// v4 artifact-facing verbs as gateway RPCs.
//
// Each method here is what an artifact (via the flowdown CLI or the
// FlowdownRuntime SDK) calls during an invocation. We REGISTER these on
// the gateway api at boot; they run inside the gateway process with
// access to all v4 modules.
//
// This file is intentionally small. Each verb is a thin adapter that:
//   1. Validates params.
//   2. Calls the right v4 module (pendingAsks, runWaits, runState,
//      eventBus, dispatcher).
//   3. Returns the JSON shape SURFACE.md § 3 specifies.
//
// Verbs implemented in THIS module:
//   - rt.state.get / set / delete
//   - rt.log / status / progress / event
//   - rt.result
//   - rt.heartbeat
//   - rt.await
//
// Verbs implemented in sibling modules (registered alongside):
//   - rt.ask_agent          → asks.ts
//   - rt.ask_human          → asks.ts (depends on mediator)
//   - rt.ask_flow           → asks.ts
//   - rt.notify_human       → notify.ts
//   - rt.touch / rt.extend  → mediatorVerbs.ts
//   - rt.webhook.register   → webhook.ts
//   - rt.contacts.find/get  → contactsRead.ts
//   - rt.media.read         → media.ts
//   - rt.asks.list          → asks.ts
//
// All verbs sit under the namespace flow.runtime.* (matches v3
// conventions). The CLI maps shorter command names to these. The six
// names the v3 flowRuntimeGateway also registers (log, updateStatus,
// setProgress, emitEvent, saveResult, heartbeat) register on the local
// bridge ONLY (skipGateway) — see registerRuntimeMethod and #475.

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import {
  appendRuntimeEvent,
  applyTransition,
  getRun,
  newId,
  saveRunResult,
} from "../flowRegistry.js";
import { createWait } from "./runWaits.js";
import { getState, setState, deleteState } from "./runState.js";
import { publishEvent } from "./eventBus.js";
import { registerRuntimeMethod } from "./registerRuntimeMethod.js";
import type { EventMatcher } from "./types.js";

export function registerCoreVerbs(api: OpenClawPluginApi): void {
  // -------------------------------------------------------------------
  // rt.state.get / set / delete
  // -------------------------------------------------------------------

  registerRuntimeMethod(api, "flow.runtime.state.get", async (params) => {
    const runId = requiredString(params.runId, "runId");
    const key = requiredString(params.key, "key");
    return getState(runId, key);
  });

  registerRuntimeMethod(api, "flow.runtime.state.set", async (params) => {
    const runId = requiredString(params.runId, "runId");
    const key = requiredString(params.key, "key");
    if (!("value" in params)) throw new Error("value is required");
    setState(runId, key, params.value);
    return { ok: true };
  });

  registerRuntimeMethod(api, "flow.runtime.state.delete", async (params) => {
    const runId = requiredString(params.runId, "runId");
    const key = requiredString(params.key, "key");
    const deleted = deleteState(runId, key);
    return { deleted };
  });

  // -------------------------------------------------------------------
  // rt.log / status / progress / event — observability emit verbs.
  // These all write to the existing flowRegistry event log (so the UI
  // can display them under the run's history).
  // -------------------------------------------------------------------

  registerRuntimeMethod(api, "flow.runtime.log", async (params) => {
    const runId = requiredString(params.runId, "runId");
    const level = (params.level as string) ?? "info";
    if (!["debug", "info", "warn", "error"].includes(level)) {
      throw new Error(`level must be one of debug|info|warn|error, got ${level}`);
    }
    const message = requiredString(params.message, "message");
    appendRuntimeEvent(runId, "runtime_log", {
      level,
      message,
      ...(params.data != null ? { data: params.data } : {}),
    });
    return { ok: true };
  }, { skipGateway: true });

  registerRuntimeMethod(api, "flow.runtime.updateStatus", async (params) => {
    const runId = requiredString(params.runId, "runId");
    const statusText = requiredString(params.message ?? params.statusText, "message");
    appendRuntimeEvent(runId, "status_updated", {
      statusText,
      ...(params.data != null ? { data: params.data } : {}),
    });
    return { ok: true };
  }, { skipGateway: true });

  registerRuntimeMethod(api, "flow.runtime.setProgress", async (params) => {
    const runId = requiredString(params.runId, "runId");
    const completed = requiredNumber(params.completed, "completed");
    const total = params.total == null ? null : requiredNumber(params.total, "total");
    const label = params.label == null ? null : String(params.label);
    appendRuntimeEvent(runId, "progress_updated", {
      completed,
      ...(total != null ? { total } : {}),
      ...(label ? { label } : {}),
    });
    return { ok: true };
  }, { skipGateway: true });

  registerRuntimeMethod(api, "flow.runtime.emitEvent", async (params) => {
    const runId = requiredString(params.runId, "runId");
    const type = requiredString(params.type, "type");
    const payload = isPlainObject(params.payload) ? params.payload : {};

    // Append to the run history (visible in UI).
    appendRuntimeEvent(runId, "domain_event", { type, payload });

    // Also publish onto the unified bus so other runs/subscriptions can
    // see it. Cross-flow await matching on `event` is deferred to v1.1
    // (see SURFACE.md § 5 / planning/runtime/SURFACE.md "deferred"),
    // but the publish path is wired now so dispatcher subscriptions can
    // already match flow.event types.
    publishEvent({
      type: `flow.event:${type}`,
      source: `run:${runId}`,
      payload: { type, payload },
    });

    return { ok: true };
  }, { skipGateway: true });

  // -------------------------------------------------------------------
  // rt.result — terminal. Run marks completed with the payload.
  // -------------------------------------------------------------------

  registerRuntimeMethod(api, "flow.runtime.saveResult", async (params) => {
    const runId = requiredString(params.runId, "runId");
    const data = "result" in params ? params.result : "data" in params ? params.data : null;
    // Use the registry's atomic result transition. The previous adapter
    // appended result_saved separately and then completed the run without
    // copying the result into flow_runs.output. Completed direct calls therefore
    // exposed output:null even though their event log held the real result.
    await saveRunResult(runId, data);

    // Mark the run completed (idempotent: if already terminal, do nothing).
    await applyTransition(runId, (current) => {
      if (["completed", "failed", "stopped", "cancelled"].includes(current.status)) {
        return { runAfter: current, events: [] };
      }
      return {
        runAfter: {
          ...current,
          status: "completed",
          completedAt: new Date().toISOString(),
          terminalReason: "completed",
        },
        events: [],
      };
    });
    return { ok: true };
  }, { skipGateway: true });

  // -------------------------------------------------------------------
  // rt.heartbeat — within-invocation stop-check.
  // -------------------------------------------------------------------

  registerRuntimeMethod(api, "flow.runtime.heartbeat", async (params) => {
    const runId = requiredString(params.runId, "runId");
    const run = getRun(runId);
    if (!run) throw new Error(`run not found: ${runId}`);
    const stopRequested = run.status === "stopped" || run.status === "cancelled";
    return {
      runId,
      status: run.status,
      stopRequested,
      reason: stopRequested ? (run.terminalReason ?? null) : null,
    };
  }, { skipGateway: true });

  // -------------------------------------------------------------------
  // rt.await — register a wait and signal the artifact to exit.
  //
  // The CLI's flowdown await command (or the SDK's rt.await) is special:
  // it does NOT return to the caller. The artifact treats the response
  // as "you may now exit 0." This RPC just records the wait; the
  // artifact's own process loop is responsible for terminating after.
  // -------------------------------------------------------------------

  registerRuntimeMethod(api, "flow.runtime.awaitRegister", async (params) => {
    const runId = requiredString(params.runId, "runId");
    const match = validateMatcher(params.match);
    const timeoutMs = params.timeoutMs == null ? null : Number(params.timeoutMs);

    const wait = createWait({
      runId,
      invocationId: `inv_${newId()}`,
      matcher: match,
      timeoutMs,
    });

    appendRuntimeEvent(runId, "artifact_awaiting", {
      waitId: wait.waitId,
      matcher: match,
      ...(timeoutMs ? { timeoutMs } : {}),
    });

    return { waitId: wait.waitId, ok: true };
  });
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function _unused_wrap(handler: (params: Record<string, unknown>) => Promise<unknown>): any {
  return async ({ params, respond }: any) => {
    try {
      const payload = await handler((params ?? {}) as Record<string, unknown>);
      respond(true, payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      respond(false, { error: "flow_runtime_error", message });
    }
  };
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required (string)`);
  }
  return value.trim();
}

function requiredNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} is required (number)`);
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validateMatcher(value: unknown): EventMatcher {
  if (!isPlainObject(value)) throw new Error("match must be an object");
  const kind = (value as { kind?: unknown }).kind;
  if (typeof kind !== "string") throw new Error("match.kind is required");
  switch (kind) {
    case "correlation":
      return { kind: "correlation", id: requiredString((value as any).id, "match.id") };
    case "channel_message":
      return {
        kind: "channel_message",
        ...(typeof (value as any).channel === "string" ? { channel: (value as any).channel } : {}),
        ...(typeof (value as any).accountId === "string" ? { accountId: (value as any).accountId } : {}),
        ...(typeof (value as any).conversationId === "string" ? { conversationId: (value as any).conversationId } : {}),
        ...(typeof (value as any).from === "string" ? { from: (value as any).from } : {}),
        ...(typeof (value as any).text === "string" ? { text: (value as any).text } : {}),
        ...(typeof (value as any).textRegex === "string" ? { textRegex: (value as any).textRegex } : {}),
      };
    case "webhook":
      return { kind: "webhook", correlationId: requiredString((value as any).correlationId, "match.correlationId") };
    case "timer":
      return { kind: "timer", at: requiredString((value as any).at, "match.at") };
    case "any_of": {
      const children = (value as any).matchers;
      if (!Array.isArray(children) || children.length === 0) {
        throw new Error("match.matchers must be a non-empty array");
      }
      return {
        kind: "any_of",
        matchers: children.map((child) => validateMatcher(child)),
      };
    }
    default:
      throw new Error(`unknown matcher kind: ${kind}`);
  }
}
