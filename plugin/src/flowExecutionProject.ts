import { type FlowBuild } from "easy/plugin-sdk/easy-flowdown";
import { flowProjectEntityId, getProject, getProjectLink } from "easy/plugin-sdk/projects";

export type FlowExecutionProjectBindingStatus =
  | "bound"
  | "missing"
  | "project_not_found"
  | "flow_not_linked";

export type FlowExecutionProjectBindingCheck = {
  ok: boolean;
  status: FlowExecutionProjectBindingStatus;
  projectId: string | null;
  message: string;
};

type FlowExecutionProjectBuild = Pick<
  FlowBuild,
  "workspaceId" | "flowName" | "executionProjectId"
>;

/**
 * Check the durable project authority sealed onto an accepted build.
 *
 * A flow may be visible in several Projects, so memberships cannot choose the
 * execution context. The accepted build records one choice and this check
 * ensures that the Project and the flow's membership still exist.
 */
export function checkFlowExecutionProjectBinding(
  build: FlowExecutionProjectBuild,
): FlowExecutionProjectBindingCheck {
  const projectId = build.executionProjectId?.trim() || null;
  if (!projectId) {
    return {
      ok: false,
      status: "missing",
      projectId: null,
      message: "The accepted build has no execution Project. Rebuild the flow from its intended Project.",
    };
  }
  if (!getProject(projectId)) {
    return {
      ok: false,
      status: "project_not_found",
      projectId,
      message: `The accepted build's execution Project no longer exists: ${projectId}. Rebuild the flow from its intended Project.`,
    };
  }
  const entityId = flowProjectEntityId(build.workspaceId, build.flowName);
  if (!getProjectLink(projectId, "flow", entityId)) {
    return {
      ok: false,
      status: "flow_not_linked",
      projectId,
      message: `The flow is no longer linked to its accepted execution Project: ${projectId}. Restore the membership or rebuild from the intended Project.`,
    };
  }
  return {
    ok: true,
    status: "bound",
    projectId,
    message: "The accepted build is bound to a valid execution Project.",
  };
}
