/**
 * The repository-rules pointer as the tools ask for it: one call per place a
 * tool can run or write (this host, a paired computer). Everything here only
 * decorates a result that has already happened, so nothing throws.
 */

import * as path from "node:path";
import type { ExecAsk } from "../../infra/exec-approvals.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { resolveAgentWorkspaceDirSync } from "../registry/agent-workspace.js";
import { findLocalRepoRules } from "./find-local.js";
import { instructionFilesInPrompt, logRepoRulesSkip, REPO_RULE_FILE_NAMES, repoRulesNotice } from "./line.js";
import { findNodeRepoRules } from "./probe-node.js";
import { takeUntoldRuleFiles } from "./told.js";

const GATEWAY = "gateway";

/** The line for a command run or a file written in `folder` on this host, or undefined. */
export function localRepoRulesNotice(params: {
  sessionKey: string | undefined;
  folder: string | undefined;
  /** The agent's own workspace, whose AGENTS.md the prompt already carries. */
  agentWorkspaceDir?: string;
}): string | undefined {
  try {
    return repoRulesNotice({
      sessionKey: params.sessionKey,
      where: GATEWAY,
      rules: findLocalRepoRules(params.folder),
      exclude: instructionFilesInPrompt({
        sessionKey: params.sessionKey,
        agentWorkspaceDir: params.agentWorkspaceDir,
      }),
    });
  } catch (error) {
    logRepoRulesSkip({ sessionKey: params.sessionKey, where: GATEWAY, reason: `lookup failed: ${String(error)}` });
    return undefined;
  }
}

/** The same for a workspace tool, which knows the calling agent rather than its workspace folder. */
export function workspaceToolRepoRulesNotice(params: {
  sessionKey: string | undefined;
  agentId: string | undefined;
  folder: string | undefined;
}): string | undefined {
  let agentWorkspaceDir: string | undefined;
  try {
    agentWorkspaceDir = params.agentId ? resolveAgentWorkspaceDirSync(params.agentId) : undefined;
  } catch {
    // An agent with no workspace here has no AGENTS.md in the prompt to leave out.
  }
  return localRepoRulesNotice({ sessionKey: params.sessionKey, folder: params.folder, agentWorkspaceDir });
}

/** The line for a command that ran in `folder` on a paired computer, or undefined. */
export async function nodeRepoRulesNotice(params: {
  sessionKey?: string;
  node: NodeListNode;
  folder: string | undefined;
  ask: ExecAsk | undefined;
}): Promise<string | undefined> {
  const where = `node:${params.node.nodeId}`;
  try {
    const rules = await findNodeRepoRules(params);
    return repoRulesNotice({ sessionKey: params.sessionKey, where, rules });
  } catch (error) {
    logRepoRulesSkip({ sessionKey: params.sessionKey, where, reason: `lookup failed: ${String(error)}` });
    return undefined;
  }
}

/** The agent opened `file` itself on this host: if it is a rule file, it needs no pointer to it. */
export function markRepoRuleFileRead(params: { sessionKey: string; file: string }): void {
  if (REPO_RULE_FILE_NAMES.includes(path.basename(params.file))) {
    takeUntoldRuleFiles({ sessionKey: params.sessionKey, where: GATEWAY, files: [path.resolve(params.file)] });
  }
}
