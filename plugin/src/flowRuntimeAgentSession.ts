import { setSessionProjectId } from "./projects.js";

export type FlowRuntimeAgentSessionRun = {
  id: string;
  projectId?: string | null;
};

export type FlowRuntimeAgentSessionDeps = {
  setSessionProjectId?: (sessionKey: string, projectId: string) => void;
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
    (params.deps?.setSessionProjectId ?? setSessionProjectId)(sessionKey, projectId);
  }
  return sessionKey;
}
