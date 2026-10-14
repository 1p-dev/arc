import fs from "node:fs";
import path from "node:path";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { agentHasLocalResourcePrincipal } from "../agents/policy/local-resource-principal.js";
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

export function getAgentScopedMediaLocalRoots(cfg: PlayerOneConfig, agentId?: string): readonly string[] {
  const roots = buildMediaLocalRoots(resolveStateDir());
  if (!agentId?.trim()) {
    return roots;
  }
  // No agent workspace is added for an imported agent: it has none here, and
  // resolving one would both create a directory in its name and widen the set
  // of local paths a caller may read on its behalf.
  if (!agentHasLocalResourcePrincipal(agentId)) {
    return roots;
  }
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  if (!workspaceDir) {
    return roots;
  }
  const normalizedWorkspaceDir = path.resolve(workspaceDir);
  if (!roots.includes(normalizedWorkspaceDir)) {
    roots.push(normalizedWorkspaceDir);
  }
  return roots;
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
