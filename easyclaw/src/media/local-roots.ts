import path from "node:path";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import type { OpenClawConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveManagedEasyTmpDir } from "../infra/managed-temp.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";

type BuildMediaLocalRootsOptions = {
  preferredTmpDir?: string;
};

let cachedPreferredTmpDir: string | undefined;

function resolveCachedPreferredTmpDir(): string {
  if (!cachedPreferredTmpDir) {
    cachedPreferredTmpDir = resolvePreferredOpenClawTmpDir();
  }
  return cachedPreferredTmpDir;
}

function buildMediaLocalRoots(
  stateDir: string,
  options: BuildMediaLocalRootsOptions = {},
): string[] {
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

export function getAgentScopedMediaLocalRoots(
  cfg: OpenClawConfig,
  agentId?: string,
): readonly string[] {
  const roots = buildMediaLocalRoots(resolveStateDir());
  if (!agentId?.trim()) {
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
 * Resolved, never a literal, on two counts. `/tmp/easy` is only the preferred
 * base -- `resolvePreferredOpenClawTmpDir` falls back to `os.tmpdir()/easy-<uid>`
 * when that is missing, unsafe or owned by another user -- and the managed
 * subdirectory beneath it is the half that matters, because that is the one the
 * gateway's reaper prunes after seven days. Scratch written directly under the
 * temp root is never collected and accumulates for the life of the instance.
 *
 * Degrades to the plain temp root when the managed root cannot be validated, so
 * an unusual or hardened /tmp costs us the better advice rather than the tool.
 */
export function getMediaScratchRoot(): string {
  if (!cachedScratchRoot) {
    try {
      cachedScratchRoot = resolveManagedEasyTmpDir();
    } catch {
      cachedScratchRoot = resolveCachedPreferredTmpDir();
    }
  }
  return cachedScratchRoot;
}
