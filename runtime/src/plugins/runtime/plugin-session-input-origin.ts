/**
 * A loaded plugin never makes a turn inside (T-inside-rule, PR #208, items 3 and 10).
 *
 * A plugin the loader loaded (`plugins/registry.ts`, `resolvePluginRuntime`) holds no turn of the operator's. So every
 * door it can start or wake a turn through carries an outside origin the runtime sets: the one it states when that is
 * outside (narrowing is allowed), else `api`, the origin of a client on this instance that is not the operator. Never
 * none: a system entry with no origin continues the session's last turn, which may be the operator's, so "no origin"
 * would let a plugin borrow it. The doors:
 *
 * - `sessionInput.deliver`: a user input's `inputProvenance.origin` and a system input's `origin`;
 * - `subagent.run`: the run's `inputProvenance`;
 * - `subagent.spawn`: the spawning turn (`requesterDeviceTurn`, its run dropped) and the child's first task;
 * - `subagent.send` and `subagent.post`: the sender's origin, set by the runtime's side from the plugin's scope
 *   (`gateway/server-plugins.ts`, `loadedPluginSenderTurn`).
 *
 * The runtime-only fields a message may carry (the harness driver, scheduled jobs and their makers, the inbox entry
 * whose thread is read into the turn, turn-scoped file read grants, and queued attachment refs) are dropped from what
 * a plugin states: only the runtime stamps them.
 *
 * The runtime's own surface (`createPluginRuntime()`, which the core registrations, the job runtime and the flow
 * runtime use) is not wrapped, so the flow runtime's stamp from a run's recorded build maker still carries the
 * operator's origin.
 */

import type { DeliverSessionInputParams, SessionInput } from "../../agents/session-input/types.js";
import type { OperatorDeviceTurn } from "../../agents/tools/policy/operator-devices.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { isInsideOrigin, type MessageOrigin } from "../../sessions/message-origin.js";
import type { SubagentRunParams, SubagentSpawnParams } from "./types.js";

/** The origin of a turn a loaded plugin starts when it states no outside one: a client of this instance's API. */
export const LOADED_PLUGIN_ORIGIN: MessageOrigin = "api";

/** Pure. The origin a plugin's turn carries: the outside one it states, else `api`. Never inside, never none. */
export function pluginStatedOrigin(stated: MessageOrigin | undefined): MessageOrigin {
  return stated !== undefined && !isInsideOrigin(stated) ? stated : LOADED_PLUGIN_ORIGIN;
}

/** Pure. A provenance a plugin states, with its origin made outside and the runtime-only fields dropped. */
export function pluginStatedProvenance(
  provenance: InputProvenance | undefined,
  kindWhenNone: InputProvenance["kind"],
): InputProvenance {
  const {
    origin,
    driverSessionKey: _driver,
    scheduledJobs: _jobs,
    scheduledJobMakers: _makers,
    ...rest
  } = provenance ?? { kind: kindWhenNone };
  return { ...rest, origin: pluginStatedOrigin(origin) };
}

function narrowInput(input: SessionInput): SessionInput {
  if (input.kind === "system") {
    const { inboxThread: _thread, ...rest } = input;
    return { ...rest, origin: pluginStatedOrigin(input.origin) };
  }
  const { inboxThread: _thread, inboundReadGrants: _grants, attachments: _attachments, ...rest } = input;
  return { ...rest, inputProvenance: pluginStatedProvenance(input.inputProvenance, "external_user") };
}

/** Pure. A plugin's delivery, with each origin it states made outside (`pluginStatedOrigin`). */
export function narrowPluginSessionInput(params: DeliverSessionInputParams): DeliverSessionInputParams {
  return { ...params, input: narrowInput(params.input) };
}

/** Pure. A plugin's run: its provenance is the plugin's, outside, whatever it states. */
export function narrowPluginRun(params: SubagentRunParams): SubagentRunParams {
  const systemEntry = params.inputSystemEntry !== undefined || params.inputSystemEntries !== undefined;
  return {
    ...params,
    inputProvenance: pluginStatedProvenance(params.inputProvenance, systemEntry ? "internal_system" : "external_user"),
  };
}

/**
 * Pure. A plugin's spawn: the spawning turn is the plugin's, outside, and names no run, so no plugin borrows another
 * session's turn by naming its run (T-inside-rule, item 7); the child's first task carries the same.
 */
export function narrowPluginSpawn(params: SubagentSpawnParams): SubagentSpawnParams {
  const { runId: _runId, origin, ...turn } = params.requesterDeviceTurn ?? {};
  const requesterDeviceTurn: OperatorDeviceTurn = {
    ...turn,
    sessionKey: params.requesterSessionKey,
    origin: { origin: pluginStatedOrigin(origin?.origin), passedOn: true },
  };
  return {
    ...params,
    requesterDeviceTurn,
    ...(params.inputProvenance
      ? { inputProvenance: pluginStatedProvenance(params.inputProvenance, "inter_session") }
      : {}),
  };
}
