import { setSessionProjectId } from "openclaw/plugin-sdk/projects";

export type FlowRuntimeAgentSessionRun = {
  id: string;
  projectId?: string | null;
};

export type FlowRuntimeAgentSessionDeps = {
  setSessionProjectId?: (sessionKey: string, projectId: string) => void;
  /** Called when the Project could not be assigned, so the run can say why. */
  onUnbound?: (info: { sessionKey: string; projectId: string; reason: string }) => void;
};

/**
 * Mint the session key for one flow-runtime agent call and bind it to the run's
 * execution Project.
 *
 * A flow run carries the Project it was accepted for, but the session it opens
 * for each agent call is brand new and, until this binding exists, assigned to
 * nothing. Every resolver downstream that re-derives a Project from the session
 * key then reads the Default Project instead: the vault exec grant check and the
 * Workspace connected-exec caller both do exactly that, and neither can tell an
 * unassigned session from one deliberately placed in Default.
 *
 * Minting and binding live in one function on purpose. A second mint site that
 * forgot the binding would fail open and silently, which is the shape of the
 * bug this fixes.
 */
export function openFlowRuntimeAgentSession(params: {
  run: FlowRuntimeAgentSessionRun;
  agentId: string;
  callId: string;
  deps?: FlowRuntimeAgentSessionDeps;
}): string {
  const sessionKey = `agent:${params.agentId}:flow-runtime:${params.run.id}:${params.callId}`;
  const projectId = params.run.projectId?.trim();
  if (projectId) {
    try {
      (params.deps?.setSessionProjectId ?? setSessionProjectId)(sessionKey, projectId);
    } catch (error) {
      // A Project can be deleted after the flow was accepted, and a suspended
      // run resumed later is not re-checked against it. Assigning is an
      // improvement to how the run is judged, never a precondition for running
      // at all, so a failure here leaves the session unbound and the resolvers
      // fall back exactly as they did before. Aborting the run instead would
      // turn a stale Project into an outage.
      params.deps?.onUnbound?.({
        sessionKey,
        projectId,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return sessionKey;
}
