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
import {
  instructionFilesInPrompt,
  logRepoRulesSkip,
  REPO_RULE_FILE_NAMES,
  type RepoRuleFiles,
  repoRulesNotice,
} from "./line.js";
import { takeUntoldRuleFiles } from "./told.js";

const GATEWAY = "gateway";

type LocalNoticeParams = {
  sessionKey: string | undefined;
  folder: string | undefined;
  /** The agent's own workspace, whose AGENTS.md the prompt already carries. */
  agentWorkspaceDir?: string;
  /** The folder the calling tool may reach; discovery never looks past it. */
  boundary?: string;
};

/** The line for a read, command or write in `folder` on this host, or undefined. */
export function localRepoRulesNotice(params: LocalNoticeParams): string | undefined {
  const rules = discover(params);
  return rules ? noticeFor(params, rules) : undefined;
}

/**
 * The same for a workspace tool, which knows the calling agent and the folder
 * it was granted, and checks each file the line would name against the
 * caller's own read access (`mayName`) before naming it.
 */
export async function workspaceToolRepoRulesNotice(params: {
  sessionKey: string | undefined;
  agentId: string | undefined;
  folder: string | undefined;
  boundary: string;
  mayName: (file: string) => Promise<boolean>;
}): Promise<string | undefined> {
  let agentWorkspaceDir: string | undefined;
  try {
    agentWorkspaceDir = params.agentId ? resolveAgentWorkspaceDirSync(params.agentId) : undefined;
  } catch {
    // An agent with no workspace here has no AGENTS.md in the prompt to leave out.
  }
  const local: LocalNoticeParams = { ...params, agentWorkspaceDir };
  const rules = discover(local);
  if (!rules) {
    return undefined;
  }
  const allowed: string[] = [];
  for (const file of rules.files) {
    if (await params.mayName(file)) {
      allowed.push(file);
    }
  }
  return noticeFor(local, { ...rules, files: allowed });
}

function discover(params: LocalNoticeParams): RepoRuleFiles | undefined {
  if (!params.sessionKey) {
    return undefined;
  }
  try {
    return findLocalRepoRules(params.folder, { boundary: params.boundary }) ?? undefined;
  } catch (error) {
    logRepoRulesSkip({ sessionKey: params.sessionKey, where: GATEWAY, reason: `lookup failed: ${String(error)}` });
    return undefined;
  }
}

function noticeFor(params: LocalNoticeParams, rules: RepoRuleFiles): string | undefined {
  return repoRulesNotice({
    sessionKey: params.sessionKey,
    where: GATEWAY,
    rules,
    exclude: instructionFilesInPrompt({ sessionKey: params.sessionKey, agentWorkspaceDir: params.agentWorkspaceDir }),
  });
}

/**
 * The agent read `file` whole on this host: if it is a rule file, it needs no
 * pointer to it. Recorded under the identity the line uses -- the folder's real
 * path joined with the name -- and only for a regular file, since a symlinked
 * rule file is never named.
 */
export function markRepoRuleFileRead(params: { sessionKey: string; file: string }): void {
  if (!REPO_RULE_FILE_NAMES.includes(path.basename(params.file))) {
    return;
  }
  let named: string;
  try {
    named = path.join(fs.realpathSync(path.dirname(path.resolve(params.file))), path.basename(params.file));
    if (!fs.lstatSync(named).isFile()) {
      return;
    }
  } catch {
    return;
  }
  takeUntoldRuleFiles({ sessionKey: params.sessionKey, where: GATEWAY, files: [named] });
}
