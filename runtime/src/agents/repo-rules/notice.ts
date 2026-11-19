/**
 * The repository-rules pointer as the tools ask for it, on the gateway host.
 * Everything here only decorates a result that has already happened, so
 * nothing throws.
 *
 * Every file the line would name first passes the calling tool's own read
 * guards (`mayName`): the host file tools' protected-path policy, a workspace
 * tool's per-file access check. A file that fails is left out silently and is
 * not recorded as told, so a later call that may read it can still name it.
 * Discovery itself (`find-local.ts`) already refuses symlinked and hard-linked
 * rule files.
 *
 * A paired computer gets no pointer yet. A probe there was in the first draft
 * of #127 and came out on review: it ran an extra command on someone's
 * computer against an access snapshot that could be stale, and Windows
 * Sidekick does not run `cmd`. It returns as its own task once Sidekick can
 * enforce the access mode when a probe is dispatched.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";
import { resolveAgentWorkspaceDirSync } from "../registry/agent-workspace.js";
import { findLocalRepoRules, isCanonicalRepoRuleFile } from "./find-local.js";
import { instructionFilesInPrompt, logRepoRulesSkip, REPO_RULE_FILE_NAMES, repoRulesNotice } from "./line.js";
import { takeUntoldRuleFiles } from "./told.js";

const GATEWAY = "gateway";

export type RepoRulesNoticeParams = {
  sessionKey: string | undefined;
  folder: string | undefined;
  /** The agent's own workspace, whose AGENTS.md the prompt already carries. */
  agentWorkspaceDir?: string;
  /** The folder the calling tool may reach; discovery never looks past it. */
  boundary?: string;
  /** The calling tool's read guards for one candidate file; a false or a throw leaves it out. */
  mayName: (file: string) => Promise<boolean>;
  /** How the line spells a file, in the form the calling tool accepts (absolute by default). */
  display?: (file: string) => string;
};

/** The line for a read, command or write in `folder` on this host, or undefined. */
export async function repoRulesNoticeFor(params: RepoRulesNoticeParams): Promise<string | undefined> {
  if (!params.sessionKey) {
    return undefined;
  }
  try {
    const rules = findLocalRepoRules(params.folder, { boundary: params.boundary });
    if (!rules) {
      return undefined;
    }
    const allowed: string[] = [];
    for (const file of rules.files) {
      if (await params.mayName(file).catch(() => false)) {
        allowed.push(file);
      }
    }
    return repoRulesNotice({
      sessionKey: params.sessionKey,
      where: GATEWAY,
      // The tool guard can await disk or database I/O; never name a path that
      // changed underneath the check.
      rules: { ...rules, files: allowed.filter(isCanonicalRepoRuleFile) },
      exclude: instructionFilesInPrompt({ sessionKey: params.sessionKey, agentWorkspaceDir: params.agentWorkspaceDir }),
      display: params.display,
    });
  } catch (error) {
    logRepoRulesSkip({ sessionKey: params.sessionKey, where: GATEWAY, reason: `lookup failed: ${String(error)}` });
    return undefined;
  }
}

/** The host file tools' guard: the same protected-path policy their own reads go through. */
export function policyMayName(policy: AgentProtectedPathPolicy): (file: string) => Promise<boolean> {
  return async (file) => {
    await policy.assertPath({ path: file, operation: "read" });
    return true;
  };
}

/** The agent's own workspace for a workspace tool, which knows the agent but not its folder. */
export function agentWorkspaceDirOf(agentId: string | undefined): string | undefined {
  try {
    return agentId ? resolveAgentWorkspaceDirSync(agentId) : undefined;
  } catch {
    // An agent with no workspace here has no AGENTS.md in the prompt to leave out.
    return undefined;
  }
}

/**
 * The agent read `file` whole on this host: if it is a rule file, it needs no
 * pointer to it. Recorded under the identity the line uses -- the folder's real
 * path joined with the name -- and only for a single-link regular file, since
 * no other rule file is ever named.
 */
export function markRepoRuleFileRead(params: { sessionKey: string; file: string }): void {
  if (!REPO_RULE_FILE_NAMES.includes(path.basename(params.file))) {
    return;
  }
  let named: string;
  try {
    named = path.join(fs.realpathSync(path.dirname(path.resolve(params.file))), path.basename(params.file));
    const stat = fs.lstatSync(named);
    if (!stat.isFile() || stat.nlink > 1) {
      return;
    }
  } catch {
    return;
  }
  takeUntoldRuleFiles({ sessionKey: params.sessionKey, where: GATEWAY, files: [named] });
}
