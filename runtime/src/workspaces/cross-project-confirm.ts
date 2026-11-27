import {
  callTextOf,
  confirmReasonRequiredMessage,
  confirmRequiredMessage,
  type ToolCallConfirm,
} from "../agents/confirm/call.js";
import { cleanConfirmReason } from "../agents/confirm/reason.js";
import { recordConfirmedCall } from "../agents/confirm/record.js";
import {
  consumeConfirmToken,
  issueConfirmToken,
  type ConfirmBinding,
  type ConfirmRefusal,
} from "../agents/confirm/tokens.js";
import type { Workspace } from "../orchestration/types.js";
import { getProject, listProjectsForEntity } from "../projects/store.js";

/**
 * A workspace in another project, reached on purpose (A-1126-37). Projects are soft boundaries that keep agents from
 * polluting each other's work, not access control (Frank, 20 Nov 2026), and a trusted agent refused here only wrote
 * the files another way. So a
 * trusted agent's tool call that reaches one is asked to confirm instead: the first call answers `confirm_required`
 * with a one-time token for that exact call, and the same call sent again with the token and a reason goes ahead and
 * is recorded (`agents/confirm/`).
 *
 * Only a tool that passes its call (`WorkspaceCallConfirm`) can be confirmed; every other caller keeps the refusal.
 * A sandboxed agent, another agent's private workspace and a workspace holding Memory Spaces keep theirs too: those
 * are decided before this is reached.
 */

export const WORKSPACE_CROSS_PROJECT_CONFIRM_KIND = "workspace:cross-project";

/** One tool call, for its confirm (`agents/confirm/call.ts`). */
export type WorkspaceCallConfirm = ToolCallConfirm;

/** The call's arguments as canonical text (`agents/confirm/call.ts`), for the workspace tools. */
export { callTextOf };

/** What the agent is told before it confirms, and what its token is bound to. */
type CrossProjectFacts = {
  workspaceId: string;
  workspaceName: string;
  projects: Array<{ id: string; name: string }>;
  callerProject: { id: string; name: string } | null;
};

function factsOf(workspace: Workspace, callerProjectId: string | null): CrossProjectFacts {
  const callerProject = callerProjectId ? getProject(callerProjectId) : null;
  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name || workspace.slug || workspace.id,
    projects: listProjectsForEntity("workspace", workspace.id)
      .map((project) => ({ id: project.id, name: project.name }))
      .toSorted((a, b) => a.id.localeCompare(b.id)),
    callerProject: callerProject ? { id: callerProject.id, name: callerProject.name } : null,
  };
}

function fingerprintOf(facts: CrossProjectFacts): string {
  return JSON.stringify([
    facts.workspaceId,
    facts.projects.map((project) => project.id),
    facts.callerProject?.id ?? null,
  ]);
}

function whereIs(facts: CrossProjectFacts): string {
  const owners = facts.projects.length
    ? `belongs to project ${facts.projects.map((project) => project.name).join(", ")}`
    : "is linked to no project";
  const here = facts.callerProject ? `this chat is in project ${facts.callerProject.name}` : "this chat has no project";
  return `'${facts.workspaceName}' ${owners}; ${here}`;
}

/** The answer that asks the agent to confirm: the facts, the token, and the exact way to send the call again. */
export class WorkspaceConfirmRequiredError extends Error {
  readonly code = "confirm_required";
  constructor(
    readonly token: string,
    readonly expiresAtMs: number,
    readonly facts: CrossProjectFacts,
    readonly tool: string,
    readonly refused?: ConfirmRefusal,
  ) {
    super(
      confirmRequiredMessage({
        facts: whereIs(facts),
        tool,
        token,
        intent: "reach it",
        factsChanged: "the workspace's projects changed since that token was issued",
        ...(refused ? { refused } : {}),
      }),
    );
    this.name = "WorkspaceConfirmRequiredError";
  }
}

/** A token sent with no reason: asked for again, and the token is not spent. */
export class WorkspaceConfirmReasonRequiredError extends Error {
  readonly code = "confirm_reason_required";
  constructor(tool: string) {
    super(confirmReasonRequiredMessage({ tool, why: "you are reaching this workspace" }));
    this.name = "WorkspaceConfirmReasonRequiredError";
  }
}

/**
 * Decide a trusted caller's call to a workspace in another project: go ahead (confirmed now, or earlier in the same
 * call), or throw the confirm step. `now` is for tests.
 */
export function confirmWorkspaceInAnotherProject(input: {
  workspace: Workspace;
  callerProjectId: string | null;
  sessionKey: string;
  runId: string | undefined;
  confirm: WorkspaceCallConfirm;
  now?: number;
}): void {
  const { confirm } = input;
  if (confirm.state.confirmed) {
    return;
  }
  const now = input.now ?? Date.now();
  const facts = factsOf(input.workspace, input.callerProjectId);
  const binding: ConfirmBinding = {
    kind: WORKSPACE_CROSS_PROJECT_CONFIRM_KIND,
    sessionKey: input.sessionKey,
    // A call with no run (a harness reaching the tool over MCP) is bound to its session alone.
    runId: input.runId ?? "",
    parts: { tool: confirm.tool, call: confirm.call },
    fingerprint: fingerprintOf(facts),
  };
  let refused: ConfirmRefusal | undefined;
  if (confirm.presented) {
    const reason = cleanConfirmReason(confirm.presented.reason);
    if (!reason) {
      throw new WorkspaceConfirmReasonRequiredError(confirm.tool);
    }
    const spent = consumeConfirmToken(confirm.presented.token, binding, now);
    if (spent.ok) {
      confirm.state.confirmed = true;
      void recordConfirmedCall({
        kind: WORKSPACE_CROSS_PROJECT_CONFIRM_KIND,
        tool: confirm.tool,
        summary: `reaching workspace ${whereIs(facts)}`,
        reason,
        sessionKey: input.sessionKey,
        runId: input.runId ?? "",
        data: {
          workspaceId: facts.workspaceId,
          workspaceName: facts.workspaceName,
          projects: facts.projects.map((project) => project.name),
          callerProject: facts.callerProject?.name ?? null,
        },
      });
      return;
    }
    const { ok: _ok, ...why } = spent;
    refused = why;
  }
  const { token, expiresAtMs } = issueConfirmToken(binding, now);
  throw new WorkspaceConfirmRequiredError(token, expiresAtMs, facts, confirm.tool, refused);
}
