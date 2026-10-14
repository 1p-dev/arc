// v4 artifact-facing verbs as runtime RPCs.
//
// Each method here is what an artifact (via the flowdown CLI or the
// FlowdownRuntime SDK) calls during an invocation. We REGISTER these on
// the runtime api at boot; they run inside the runtime process with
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
//   - rt.await
//
// rt.log / status / progress / event / result / heartbeat are NOT here:
// those six names are also the v3 surface, and their single merged
// implementations live in flowRuntimeGateway.ts, registered once to both
// the WebSocket runtime and the artifact local bridge (#466, #475).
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
// conventions). The CLI maps shorter command names to these.

import { correlationIdsIn } from "../../../flowdown/runtime/matcher.js";
import { takeRetainedAskEvent } from "../../../flowdown/runtime/pending-asks.js";
import { createWait } from "../../../flowdown/runtime/run-waits.js";
import type { EventMatcher, FlowEvent } from "../../../flowdown/runtime/types.js";
import { appendRuntimeEvent, newId } from "../../../flowdown/store/runs.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import { replayToWait } from "./dispatcher.js";
import { registerRuntimeMethod } from "./registerRuntimeMethod.js";
import { getState, setState, deleteState } from "./runState.js";

export function registerCoreVerbs(api: PlayerOnePluginApi): void {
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
    if (!("value" in params)) {
      throw new Error("value is required");
    }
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

    // An ask this wait listens for may have settled before the wait existed:
    // the dispatcher then kept its outcome on the ask. Take it now, in the same
    // synchronous step as the wait's creation, and replay it to this wait,
    // once (#891). The run's process is still alive here, so the resume holds
    // the wake and delivers it when the process exits.
    const settled: FlowEvent[] = [];
    for (const correlationId of correlationIdsIn(match)) {
      const event = takeRetainedAskEvent(correlationId, runId);
      if (event) {
        settled.push(event);
      }
    }
    try {
      appendRuntimeEvent(runId, "artifact_awaiting", {
        waitId: wait.waitId,
        matcher: match,
        ...(timeoutMs ? { timeoutMs } : {}),
        ...(settled.length > 0 ? { settledBeforeWait: settled.map((event) => event.correlationId) } : {}),
      });
    } finally {
      // Taken outcomes are replayed even if the trail write fails: nothing
      // else holds them now.
      for (const event of settled) {
        replayToWait(wait, event);
      }
    }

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validateMatcher(value: unknown): EventMatcher {
  if (!isPlainObject(value)) {
    throw new Error("match must be an object");
  }
  const kind = (value as { kind?: unknown }).kind;
  if (typeof kind !== "string") {
    throw new Error("match.kind is required");
  }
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
