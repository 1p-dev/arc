/**
 * The build-admission marker and the trusted credential-execution seam.
 *
 * The executor's variable, setter and reader are one unit on a process-wide
 * slot: a setter split from its reader is two variables and an executor that is
 * silently unavailable.
 *
 * A sibling of `build-gateway.ts`, split under rule 10: every declaration is
 * exported here, and what is INTERNAL to the build runtime is internal by
 * being absent from that entry point's surface rather than by a keyword.
 */

import type { MessageOrigin, TurnOrigin } from "../../sessions/message-origin.js";
/**
 * Compiling, accepting and smoke-testing a Flowdown build.
 *
 * The 75 api-free declarations of `plugin/src/flowRuntimeGateway.ts`, moved
 * verbatim under rule 10's two controls (coverage: every non-blank line lands
 * in exactly one module; identity: each body re-derived from the original's
 * line ranges and compared). What stayed is the 31 that reach
 * `PlayerOnePluginApi` -- `registerFlowRuntimeGateway`, the handler map it
 * installs, `injectMessageIntoSession`, `callAgent` -- which wait on the boot
 * wiring's retirement.
 *
 * The boundary is DIRECT api use, not reachability. A pure helper an api
 * function happens to call is still pure, and the whole reachable set would
 * have stranded 1,700 lines. This only became true when `_gatewayApi` died in
 * the previous series: one module-level handle, used for one call, pinned all
 * of this to the plugin.
 *
 * The credential executor moved as a unit -- variable, setter and reader --
 * because a setter split from its reader is two variables and an executor that
 * is silently unavailable. It is on a process-wide slot for the same reason
 * every other crossing registry in this chunk is: the loader evaluates runtime
 * modules a second time, and the plugin's boot writes through the seam.
 */
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { flowBuildMakerOriginOfTurn } from "../builds/maker-origin.js";
import { type FlowRun } from "../lib/types.js";

export interface FlowRuntimeCredentialExecutorInput {
  /** Present for normal flow runs; provider runtimes use the same broker executor. */
  run?: FlowRun;
  bindingName: string;
  runtimeIdentity: string;
  /** Trusted runtime memory only. Never return or log this capability. */
  capability: string;
  sessionId: string;
  /** Mirrors the approved broker binding width so FIFO admission never exceeds it. */
  maxConcurrentRequests: number;
  request: Record<string, unknown>;
}

export type FlowRuntimeCredentialExecutor = (input: FlowRuntimeCredentialExecutorInput) => Promise<unknown>;

/**
 * The trusted credential-execution seam, on a process-wide slot rather than a
 * module variable. The plugin installs it at boot through the seam and every
 * reader here is runtime-side; the loader evaluates this module a second time,
 * so a module variable would leave the installer writing one copy and the
 * readers finding none.
 */
export const CREDENTIAL_EXECUTOR_KEY = Symbol.for("player-one.flowdown.runtime.credential-executor");

export function credentialExecutorSlot(): { current?: FlowRuntimeCredentialExecutor } {
  return resolveGlobalSingleton<{ current?: FlowRuntimeCredentialExecutor }>(CREDENTIAL_EXECUTOR_KEY, () => ({}));
}

export const FLOWDOWN_BUILD_ADMISSION_MARKER = Symbol("flowdown-build-admission");

export type FlowdownBuildAdmission = Readonly<{
  marker: symbol;
  acceptanceMode: "modern";
  /** The origin of the turn that asked for the build, recorded as the flow's maker (`builds/maker-origin.ts`). */
  makerOrigin: MessageOrigin | null;
}>;

/**
 * Issue the in-process capability consumed by the accepted-build mutation
 * boundary. The Flowdown compiler tool calls this only after it has verified
 * the persisted job, dispatch, run, task and worker seal. JSON RPC callers
 * cannot reproduce the marker.
 */
export function createFlowdownCompilerBuildAdmission(buildingTurn?: TurnOrigin): FlowdownBuildAdmission {
  return Object.freeze({
    marker: FLOWDOWN_BUILD_ADMISSION_MARKER,
    acceptanceMode: "modern" as const,
    makerOrigin: flowBuildMakerOriginOfTurn(buildingTurn),
  });
}

/**
 * Main supplies the narrow broker/helper implementation. It must execute as
 * input.runtimeIdentity and must never expose input.capability to the artifact.
 */
export function setFlowRuntimeCredentialExecutor(executor: FlowRuntimeCredentialExecutor | undefined): void {
  credentialExecutorSlot().current = executor;
}

/** Shared trusted execution seam for flow and trigger-provider runtimes. */
export function executeInstalledFlowRuntimeCredentialRequest(
  input: FlowRuntimeCredentialExecutorInput,
): Promise<unknown> {
  if (!credentialExecutorSlot().current) {
    throw new Error("Flowdown credential executor is unavailable");
  }
  return credentialExecutorSlot().current!(input);
}
