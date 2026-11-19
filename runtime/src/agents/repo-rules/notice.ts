/**
 * The repository-rules pointer as the tools ask for it, on the gateway host.
 * Everything here only decorates a result that has already happened, so
 * nothing throws.
 *
 * A paired computer gets no pointer yet. A probe there was in the first draft
 * of #127 and came out on review: it ran an extra command on someone's
 * computer against an access snapshot that could be stale, and Windows
 * Sidekick does not run `cmd`. It returns as its own task once Sidekick can
 * enforce the access mode when a probe is dispatched.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { resolveAgentWorkspaceDirSync } from "../registry/agent-workspace.js";
import { findLocalRepoRules } from "./find-local.js";
import { instructionFilesInPrompt, logRepoRulesSkip, REPO_RULE_FILE_NAMES, repoRulesNotice } from "./line.js";
import { takeUntoldRuleFiles } from "./told.js";

const GATEWAY = "gateway";

/** The line for a read, command or write in `folder` on this host, or undefined. */
export function localRepoRulesNotice(params: {
  sessionKey: string | undefined;
  folder: string | undefined;
  /** The agent's own workspace, whose AGENTS.md the prompt already carries. */
  agentWorkspaceDir?: string;
  /** The folder the calling tool may reach; discovery never looks past it. */
  boundary?: string;
}): string | undefined {
  if (!params.sessionKey) {
    return undefined;
  }
  try {
    return repoRulesNotice({
      sessionKey: params.sessionKey,
      where: GATEWAY,
      rules: findLocalRepoRules(params.folder, { boundary: params.boundary }),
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

/** The same for a workspace tool, which knows the calling agent and the folder it was granted. */
export function workspaceToolRepoRulesNotice(params: {
  sessionKey: string | undefined;
  agentId: string | undefined;
  folder: string | undefined;
  boundary: string;
}): string | undefined {
  let agentWorkspaceDir: string | undefined;
  try {
    agentWorkspaceDir = params.agentId ? resolveAgentWorkspaceDirSync(params.agentId) : undefined;
  } catch {
    // An agent with no workspace here has no AGENTS.md in the prompt to leave out.
  }
  return localRepoRulesNotice({ ...params, agentWorkspaceDir });
}

/**
 * The agent read `file` whole on this host: if it is a rule file, it needs no
 * pointer to it. Marked by real path, the spelling the line uses.
 */
export function markRepoRuleFileRead(params: { sessionKey: string; file: string }): void {
  if (!REPO_RULE_FILE_NAMES.includes(path.basename(params.file))) {
    return;
  }
  let real: string;
  try {
    real = fs.realpathSync(path.resolve(params.file));
  } catch {
    return;
  }
  takeUntoldRuleFiles({ sessionKey: params.sessionKey, where: GATEWAY, files: [real] });
}
