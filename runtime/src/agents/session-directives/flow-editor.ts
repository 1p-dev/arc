/**
 * Flow-editor session state + system-prompt directive.
 *
 * Mirrors the forge-directive pattern: a process-local map tracks sessions
 * that were opened via the "Edit flow" button on the Flows management page.
 * The `before_prompt_build` hook reads this to inject flow-editing context
 * into the system prompt and force-load the Flowdown routing/authoring skills.
 */

import * as nodePath from "path";
import { resolvePlayerOneManagedSkillsDir } from "../../canon/paths.js";
import { sessionIndexGet } from "../../chat-catalog/session-index.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

export interface FlowEditorSessionState {
  workspaceId: string;
  /** Workspace-relative path to the FLOW.md file. */
  flowPath: string;
  flowName: string;
  ts: number;
}

/**
 * ONE state map across BOTH module graphs, for the same reason as
 * `forgeActiveSessions`: the RPC writes it, the prompt builder reads it, and
 * the plugin loader evaluates this module twice. The `sessionIndexGet`
 * fallback in `isFlowEditorSession` would mask a split for the boolean while
 * `getFlowEditorState` still returned undefined -- so the session would be
 * recognised as a flow editor whose flow is unknown, which is the confusing
 * half-working shape rather than a clean failure.
 */
export const flowEditorSessions = resolveGlobalSingleton(
  Symbol.for("player-one.agents.flow-editor-sessions"),
  () => new Map<string, FlowEditorSessionState>(),
);

export function isFlowEditorSession(sessionKey: string): boolean {
  if (!sessionKey) {
    return false;
  }
  if (flowEditorSessions.has(sessionKey)) {
    return true;
  }
  return sessionIndexGet(sessionKey)?.kind === "flow-editor";
}

export function getFlowEditorState(sessionKey: string): FlowEditorSessionState | undefined {
  return flowEditorSessions.get(sessionKey);
}

export function buildFlowEditorDirective(sessionKey: string): string {
  const state = flowEditorSessions.get(sessionKey);
  const managedSkillsDir = resolvePlayerOneManagedSkillsDir();
  const flowRouterSkillPath = nodePath.join(managedSkillsDir, "flow-router", "SKILL.md");
  const flowdownSkillPath = nodePath.join(managedSkillsDir, "flowdown", "SKILL.md");

  const lines = [
    "## Flow editor session",
    `This session is a **flow editor**. The operator opened it from the Flows management page to view and edit a specific flow. Stay in Flowdown v2 mode and route every flow action before acting.`,
    "",
    "**Required first step (before replying)**:",
    `1. \`read_file\` \`${flowRouterSkillPath}\` -- decides whether this is authoring, linting, compile, accept/run, provider setup, or debugging.`,
    `2. \`read_file\` \`${flowdownSkillPath}\` -- the full Flowdown authoring/editing spec when the routed action touches source.`,
  ];

  if (state) {
    lines.push(
      `3. Open the flow in the visualiser: \`panels({ action: "open", kind: "flow", title: "${state.flowName.slice(0, 24)}", workspaceId: "${state.workspaceId}", path: "${state.flowPath}" })\``,
      `4. \`read_file\` the flow source so you understand its current content.`,
      "",
      "**Flow being edited:**",
      `- Name: **${state.flowName}**`,
      `- Path: \`${state.flowPath}\``,
      `- Workspace: \`${state.workspaceId}\``,
    );
  } else {
    lines.push(
      "",
      "No flow target published yet -- the operator just opened the editor. Read the skill above and wait for them to describe what they want.",
    );
  }

  lines.push(
    "",
    "When editing the flow file, always write the full updated FLOW.md back. After each edit the visualiser auto-refreshes so the operator sees changes immediately.",
    "If the operator asks to run/test/compile/approve/debug the flow, route through `flow-router` first. Use the Flowdown v2 lifecycle: lint the source, start a managed Flowdown compile job, let the coordinator handle validation and acceptance, then start the accepted artifact with `flow.runs.start`. The old interpreter tools have been removed.",
  );

  return lines.join("\n");
}
