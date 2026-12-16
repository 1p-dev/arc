/**
 * Firing a compiled flow's trigger: resolve the accepted build, check the
 * execution project still binds, start the artifact, and record the fire.
 *
 * Split out of `plugin/src/flowTriggerRuntime.ts`, whose remaining half
 * registers runtime methods and the inbound message hook and so still needs
 * the plugin api. This function stopped needing it in series 17n, when the
 * healing backend went on a slot instead of being threaded through three
 * callers; it is the middle link of the chain that ends with
 * `emitProviderEvent`.
 *
 * The `code` on a failure is the part callers act on: a schedule (the cron
 * ticker, a provider) stops re-firing on `inactive`, `no_build`,
 * `artifact_missing` or `execution_project_invalid`, because none of those can
 * succeed until a new build is accepted. Its absence means the failure was
 * transient and re-firing is reasonable.
 */
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { checkFlowExecutionProjectBinding } from "../builds/execution-project.js";
import { computeFlowSourceHash, getLatestSuccessfulFlowBuild } from "../builds/registry.js";
import { getAllFlowTriggerSubscriptions } from "../list.js";
import { getFlowTriggerState, recordFlowTriggerFire, type FlowTriggerSubscription } from "../store/trigger-registry.js";
import { startArtifactRun } from "./artifact-runner.js";
import { requestFlowRunHealing } from "./healing.js";

export async function fireCompiledTrigger(
  subscription: FlowTriggerSubscription,
  params: {
    reason: string;
    payload: Record<string, unknown>;
    trigger?: Record<string, unknown>;
    agentId?: string;
    projectId?: string;
    starterOrigin?: MessageOrigin | null;
  },
): Promise<{
  ok: boolean;
  runId?: string;
  error?: string;
  buildId?: string;
  /** Set on failures that can NEVER succeed until a new build is accepted --
   *  callers with a schedule (the cron ticker) use it to stop re-firing into
   *  the void. Absent on transient/run-time failures. */
  code?: "inactive" | "no_build" | "artifact_missing" | "execution_project_invalid";
}> {
  const build = getLatestSuccessfulFlowBuild({
    workspaceId: subscription.workspaceId,
    flowName: subscription.flowName,
  });
  if (!build) {
    const error =
      "No accepted compiled build exists for this flow. Compile and accept the flow before enabling trigger execution.";
    recordFlowTriggerFire({ subscription, error });
    return { ok: false, error, code: "no_build" };
  }
  if (!build.artifactAvailable) {
    const error = `Accepted build ${build.id} no longer has available artifact files. Recompile the flow.`;
    recordFlowTriggerFire({ subscription, error });
    return { ok: false, error, code: "artifact_missing", buildId: build.id };
  }

  // A caller can hold an active subscription while an accepted build removes
  // or replaces it. Rehydrate from the current accepted contract before the
  // durable state check so a deleted state row cannot revive the stale object.
  const currentSubscription = (
    await getAllFlowTriggerSubscriptions({
      workspaceId: subscription.workspaceId,
    })
  ).find(
    (entry) =>
      entry.id === subscription.id &&
      entry.flowName === subscription.flowName &&
      entry.flowPath === subscription.flowPath,
  );
  if (!currentSubscription) {
    return {
      ok: false,
      error:
        "Trigger execution was not started because the subscription no longer belongs to the latest accepted build.",
      code: "inactive",
      buildId: build.id,
    };
  }

  const persistedState = getFlowTriggerState(currentSubscription.id)?.state;
  const effectiveState = persistedState ?? currentSubscription.state;
  if (effectiveState !== "active") {
    return {
      ok: false,
      error: `Trigger execution was not started because the subscription is ${effectiveState}.`,
      code: "inactive",
      buildId: build.id,
    };
  }

  const currentHash = computeFlowSourceHash(currentSubscription.flowPath);
  if (build.sourceHash && currentHash && build.sourceHash !== currentHash) {
    const error =
      "The flow source has changed since the accepted build. Recompile and accept the latest source before running this trigger.";
    recordFlowTriggerFire({ subscription: currentSubscription, error });
    return { ok: false, error, buildId: build.id };
  }
  if (build.sourceHash && !currentHash) {
    const error = "The flow source file could not be read. Trigger execution was not started.";
    recordFlowTriggerFire({ subscription: currentSubscription, error });
    return { ok: false, error, buildId: build.id };
  }

  try {
    // Acceptance replaces the complete trigger contract. Recheck the build at
    // the final execution boundary so membership and artifact stay coherent.
    const dispatchBuild = getLatestSuccessfulFlowBuild({
      workspaceId: currentSubscription.workspaceId,
      flowName: currentSubscription.flowName,
    });
    if (!dispatchBuild || dispatchBuild.id !== build.id) {
      return {
        ok: false,
        error:
          "Trigger execution was not started because the accepted build changed during dispatch. Retry with the current subscription.",
        buildId: dispatchBuild?.id ?? build.id,
      };
    }
    let executionProjectId = params.projectId;
    if (dispatchBuild.executionProjectId) {
      if (params.projectId && params.projectId !== dispatchBuild.executionProjectId) {
        const error = "Trigger execution Project does not match the authority sealed onto the accepted build.";
        recordFlowTriggerFire({ subscription: currentSubscription, error });
        return {
          ok: false,
          error,
          code: "execution_project_invalid",
          buildId: dispatchBuild.id,
        };
      }
      const binding = checkFlowExecutionProjectBinding(dispatchBuild);
      if (!binding.ok) {
        recordFlowTriggerFire({ subscription: currentSubscription, error: binding.message });
        return {
          ok: false,
          error: binding.message,
          code: "execution_project_invalid",
          buildId: dispatchBuild.id,
        };
      }
      executionProjectId = binding.projectId!;
    }
    const run = await startArtifactRun({
      workspaceId: currentSubscription.workspaceId,
      flowName: currentSubscription.flowName,
      // Legacy builds without a binding preserve the old resolver behaviour.
      // Every newly accepted build supplies this explicit authority.
      projectId: executionProjectId,
      flowPath: currentSubscription.flowPath,
      artifact: dispatchBuild.artifact,
      shape: dispatchBuild.shape,
      input: {
        trigger: {
          id: currentSubscription.id,
          type: currentSubscription.type,
          reason: params.reason,
          declaration: currentSubscription.declaration,
          ...params.trigger,
        },
        payload: params.payload,
      },
      agentId: params.agentId ?? "main",
      triggeredBy: { kind: "trigger", ref: currentSubscription.id },
      buildId: dispatchBuild.id,
      sourceHash: dispatchBuild.sourceHash,
      starterOrigin: params.starterOrigin ?? null,
      onRuntimeError: (failure) => requestFlowRunHealing(failure),
    });
    recordFlowTriggerFire({ subscription: currentSubscription, runId: run.id });
    return { ok: true, runId: run.id, buildId: dispatchBuild.id };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    recordFlowTriggerFire({ subscription: currentSubscription, error });
    return { ok: false, error, buildId: build.id };
  }
}

// Moved to runtime/src/flowdown/list.ts by chunk 18 (it is a flat-map over
// listFlows and needed nothing else here). Imported for this file's own six
// call sites and re-exported so the eight plugin importers stay unchanged.
// `export { x } from` alone would not bind it locally.
export { getAllFlowTriggerSubscriptions };
