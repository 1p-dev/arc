/**
 * The one line that points a session to the rule files of the repository it is
 * working in (gate 2, T-7b2e5d9a3c46).
 *
 * A pointer, never the files: a repository's `AGENTS.md` in every turn would
 * cost thousands of tokens a turn. The line rides the answer of the tool that
 * first ran or wrote inside the repository, so it costs nothing on any other
 * turn and the system prompt and its cache are untouched. The files are the
 * repository owner's text; Arc points to them and does not vouch for them.
 */

import {
  AGENT_INSTRUCTIONS_FILENAME,
  resolveAllAgentsFilePath,
  resolveProjectAgentsFilePath,
} from "../../instructions/store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getSessionProjectId } from "../../projects/store.js";
import { takeUntoldRuleFiles } from "./told.js";

const log = createSubsystemLogger("agents/repo-rules");

/** The rule files each harness reads by itself; the line points to whichever a repository has. */
export const REPO_RULE_FILE_NAMES: readonly string[] = ["AGENTS.md", "CLAUDE.md"];

/** A repository root and the rule files on the way from the working folder up to it, root first. */
export type RepoRuleFiles = { root: string; files: string[] };

/**
 * "In full": two coders this morning read only the top third of a 241-line
 * file. Each path is JSON-quoted, so a name holding a newline or a control
 * character cannot change the line's shape.
 */
export function repoRulesLine(files: readonly string[], display: (file: string) => string = (file) => file): string {
  const named = files.map((file) => JSON.stringify(display(file))).join(", ");
  return `This repo has its own rules for working in it: ${named}. Read them in full before you change anything here.`;
}

/**
 * The line for this session, or undefined when every file has been pointed to
 * already, or none is left once `exclude` is taken out.
 */
export function repoRulesNotice(params: {
  sessionKey: string | undefined;
  /** Where the files are; "gateway" for this host, the only place discovered today. */
  where: string;
  rules: RepoRuleFiles | null;
  exclude?: readonly string[];
  /** How the line spells a file; the told record keeps the absolute path either way. */
  display?: (file: string) => string;
}): string | undefined {
  if (!params.sessionKey || !params.rules) {
    return undefined;
  }
  const exclude = new Set(params.exclude ?? []);
  const files = params.rules.files.filter((file) => !exclude.has(file));
  const untold = takeUntoldRuleFiles({ sessionKey: params.sessionKey, where: params.where, files });
  return untold.length > 0 ? repoRulesLine(untold, params.display) : undefined;
}

/**
 * The instruction files the prompt already carries in full (site, project and
 * the agent's own, `prompt-config/instruction-files.ts`). An agent's workspace
 * can be a git repository, and pointing to a file it already has is noise.
 */
export function instructionFilesInPrompt(params: { sessionKey?: string; agentWorkspaceDir?: string }): string[] {
  const files: string[] = [];
  try {
    files.push(resolveAllAgentsFilePath());
  } catch {
    // No site scope here; nothing to leave out.
  }
  if (params.sessionKey) {
    try {
      files.push(resolveProjectAgentsFilePath(getSessionProjectId(params.sessionKey)));
    } catch {
      // No project scope for this session; nothing to leave out.
    }
  }
  if (params.agentWorkspaceDir) {
    files.push(`${params.agentWorkspaceDir.replace(/[\\/]+$/, "")}/${AGENT_INSTRUCTIONS_FILENAME}`);
  }
  return files;
}

const loggedSkips = new Set<string>();
const MAX_LOGGED_SKIPS = 5_000;

/**
 * Silent to the agent, never to the log: once per session, place and reason, so
 * a missing pointer can be traced without a line on every command.
 */
export function logRepoRulesSkip(params: {
  sessionKey: string | undefined;
  where: string;
  reason: string;
  folder?: string;
}): void {
  const key = `${params.sessionKey ?? ""}\0${params.where}\0${params.reason}\0${params.folder ?? ""}`;
  if (loggedSkips.has(key)) {
    return;
  }
  if (loggedSkips.size >= MAX_LOGGED_SKIPS) {
    loggedSkips.clear();
  }
  loggedSkips.add(key);
  log.info(`repo rules not checked: ${params.reason}`, {
    evt: "repo_rules_skipped",
    sessionKey: params.sessionKey,
    where: params.where,
    reason: params.reason,
  });
}

export function resetRepoRulesLogForTests(): void {
  loggedSkips.clear();
}
