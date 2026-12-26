import fs from "node:fs";
import path from "node:path";
import { resolveSessionAgentId } from "../agents/agent-scope.js";
import { agentHasLocalResourcePrincipal, isAgentJailed } from "../agents/policy/local-resource-principal.js";
import { resolveAgentWorkspaceDirSync } from "../agents/registry/agent-workspace.js";
import { resolveSessionProjectWorkspace } from "../agents/session-project-workspace.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveManagedPlayerOneTmpDir } from "../infra/managed-temp.js";
import { resolvePreferredPlayerOneTmpDir } from "../infra/tmp-player-one-dir.js";

type BuildMediaLocalRootsOptions = {
  preferredTmpDir?: string;
};

let cachedPreferredTmpDir: string | undefined;

function resolveCachedPreferredTmpDir(): string {
  if (!cachedPreferredTmpDir) {
    cachedPreferredTmpDir = resolvePreferredPlayerOneTmpDir();
  }
  return cachedPreferredTmpDir;
}

function buildMediaLocalRoots(stateDir: string, options: BuildMediaLocalRootsOptions = {}): string[] {
  const resolvedStateDir = path.resolve(stateDir);
  const preferredTmpDir = options.preferredTmpDir ?? resolveCachedPreferredTmpDir();
  return [
    preferredTmpDir,
    path.join(resolvedStateDir, "media"),
    path.join(resolvedStateDir, "workspace"),
    path.join(resolvedStateDir, "sandboxes"),
  ];
}

export function getDefaultMediaLocalRoots(): readonly string[] {
  return buildMediaLocalRoots(resolveStateDir());
}

/** What a read on a session's behalf may come from, and where its relative paths point. */
export type SessionMediaLocalRoots = {
  /** The roots a local path must sit inside. */
  roots: string[];
  /** The session's own workspace: its project's in a project chat, else its agent's. */
  workspaceDir?: string;
  /** The project's default workspace, when the session may read there. */
  projectWorkspaceDir?: string;
  /** The agent's own workspace, which a spawned helper's inherited one overrides: where it is even in a project chat. */
  agentWorkspaceDir?: string;
};

/**
 * The one answer to what a session's send, or its media tools, may read (#92).
 *
 * The default roots, the agent's own workspace from the registry (the authority
 * on where it is), and in a project chat the project's default workspace: a
 * session that belongs to a project works there (#598, #615), so a file it
 * wrote there is one it can send. Outbound sends built their roots from the
 * agent id alone, three times over, and refused the project chat's own file
 * while every file tool had written it there (#92).
 *
 * Never the project for a jailed agent, whose jail cannot see it, and nothing
 * past the defaults for an agent that runs on another instance: it has no
 * workspace here, and resolving one would create a directory in its name and
 * widen what a caller may read on its behalf. The same rule as
 * `sessions/generated-media-destination.ts`.
 */
export function resolveSessionMediaLocalRoots(params: {
  cfg?: PlayerOneConfig;
  agentId?: string;
  sessionKey?: string;
  /** The run's own workspace, when the caller holds it: the registry's strongest answer. */
  runtimeWorkspaceDir?: string;
  /**
   * A sandboxed run's sandbox. Such a run reads its sandbox and the temp root,
   * never the session's workspaces on the host nor another agent's sandbox
   * (#92 review: a sandboxed project chat's send was handed the real project
   * workspace, and a channel reading `mediaUrl` read from it).
   */
  sandboxRoot?: string;
}): SessionMediaLocalRoots {
  const sandboxRoot = params.sandboxRoot?.trim();
  if (sandboxRoot) {
    // Its own sandbox and the temp root only: the default roots hold
    // `<stateDir>/sandboxes`, every agent's sandbox (#92 review, second round).
    const sandboxDir = path.resolve(sandboxRoot);
    return { roots: [...new Set([resolveCachedPreferredTmpDir(), sandboxDir])], workspaceDir: sandboxDir };
  }
  const roots = buildMediaLocalRoots(resolveStateDir());
  const sessionKey = params.sessionKey?.trim() || undefined;
  const agentId =
    params.agentId?.trim() || (sessionKey ? resolveSessionAgentId({ sessionKey, config: params.cfg }) : undefined);
  if (!agentId || !agentHasLocalResourcePrincipal(agentId)) {
    return { roots };
  }
  const agentWorkspaceDir = resolvedDir(() =>
    resolveAgentWorkspaceDirSync(agentId, { runtimeWorkspaceDir: params.runtimeWorkspaceDir, config: params.cfg }),
  );
  const projectWorkspaceDir =
    sessionKey && !isAgentJailed(agentId, { sessionKey })
      ? resolvedDir(() => resolveSessionProjectWorkspace(sessionKey)?.workspaceDir)
      : undefined;
  for (const dir of [agentWorkspaceDir, projectWorkspaceDir]) {
    if (dir && !roots.includes(dir)) {
      roots.push(dir);
    }
  }
  return { roots, workspaceDir: projectWorkspaceDir ?? agentWorkspaceDir, projectWorkspaceDir, agentWorkspaceDir };
}

/** A workspace that cannot be resolved costs the caller that root, never its others. */
function resolvedDir(resolve: () => string | undefined): string | undefined {
  try {
    const dir = resolve()?.trim();
    return dir ? path.resolve(dir) : undefined;
  } catch {
    return undefined;
  }
}

/** The roots for an agent with no session to read for: a channel's own reply path. */
export function getAgentScopedMediaLocalRoots(cfg: PlayerOneConfig, agentId?: string): readonly string[] {
  return resolveSessionMediaLocalRoots({ cfg, agentId }).roots;
}

let cachedScratchRoot: string | undefined;

/**
 * The one media root an agent is expected to WRITE to.
 *
 * Resolved, never a literal, on two counts. `/tmp/player-one` is only the preferred
 * base -- `resolvePreferredPlayerOneTmpDir` falls back to `os.tmpdir()/player-one-<uid>`
 * when that is missing, unsafe or owned by another user -- and the managed
 * subdirectory beneath it is the half that matters, because that is the one the
 * runtime's reaper prunes after seven days. Scratch written directly under the
 * temp root is never collected and accumulates for the life of the instance.
 *
 * Degrades to the plain temp root when the managed root cannot be validated, so
 * an unusual or hardened /tmp costs us the better advice rather than the tool.
 */
export function getMediaScratchRoot(): string {
  if (!cachedScratchRoot) {
    try {
      cachedScratchRoot = resolveManagedPlayerOneTmpDir();
    } catch {
      cachedScratchRoot = resolveCachedPreferredTmpDir();
    }
  }
  return cachedScratchRoot;
}

/**
 * Which of these roots are actually on this instance's disk, for GUIDANCE only.
 *
 * `buildMediaLocalRoots` returns its four roots unconditionally, and must keep
 * doing so: on k8s `<stateDir>/workspace` does not exist, but the guard locates
 * the state dir *through* it -- `assertLocalMediaAllowed` looks for the root
 * whose basename is `workspace` in order to reject sibling per-agent
 * `workspace-<agent>` trees. Drop it and one agent's workspace quietly opens to
 * another. So the access list stays complete and only what we SAY gets filtered
 * (#429).
 *
 * Permissions decide the uncertain case, not existence: a path we cannot stat
 * because a parent denies us is reported PRESENT. We genuinely do not know, and
 * under-listing a root the guard accepts is a far smaller error than hiding one.
 * Only a definite ENOENT/ENOTDIR counts as absent.
 */
export function filterPresentMediaLocalRoots(
  roots: readonly string[],
  // Injected the way resolvePreferredPlayerOneTmpDir takes its fs seams: mocking
  // node:fs globally breaks the test runner, which itself stats constantly.
  options: { statSync?: (path: string) => { isDirectory(): boolean } } = {},
): string[] {
  const statSync = options.statSync ?? fs.statSync;
  return roots.filter((root) => {
    try {
      return statSync(root).isDirectory();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code !== "ENOENT" && code !== "ENOTDIR";
    }
  });
}

let ensuredDefaultRoots = false;

/**
 * Create the default media roots when they are missing.
 *
 * On a k8s tenant `<stateDir>/workspace` and `<stateDir>/sandboxes` do not exist
 * until something happens to want them -- workspaces live under the config home,
 * and a sandbox root arrives with the first sandbox -- so the roots we authorize,
 * and now name in the tool description, pointed at directories that were not
 * there (#429).
 *
 * `recursive: true, mode: 0o700`, the same shape as `ensureMediaDir()`. These
 * hold user media, and that mode is why `<stateDir>/media` is private on k8s.
 * Directories that already exist are left exactly as they are: mai's roots are
 * 0775 from an older umask, and quietly tightening a directory this function did
 * not create is how you break something you cannot see from here.
 *
 * Best effort by construction. A read-only or full filesystem has to degrade the
 * advice, never take out tool registration -- the guard does not care whether the
 * directory exists, and an unadvertised root is still an allowed one.
 */
export function ensureMediaLocalRoots(): void {
  if (ensuredDefaultRoots) {
    return;
  }
  ensuredDefaultRoots = true;
  for (const root of getDefaultMediaLocalRoots()) {
    try {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    } catch {
      // Left absent: it goes unadvertised and the guard is unaffected.
    }
  }
}

/** Test seam: forget that the roots were ensured. */
export function resetEnsuredMediaLocalRootsForTest(): void {
  ensuredDefaultRoots = false;
}
