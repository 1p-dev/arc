import type { Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import { relativeWithin, resolvePlayerOneManagedSkillsDir } from "../../canon/paths.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveUserPath } from "../../utils.js";
import { bumpSkillsInvalidationEpoch } from "./invalidation-epoch.js";
import { resolvePluginSkillDirs } from "./plugin-skills.js";
import { WORKSPACE_SKILL_ROOTS } from "./workspace-skill-roots.js";

type SkillsChangeEvent = {
  workspaceDir?: string;
  /** Set for a change in one project's skill libraries (#854). */
  projectId?: string;
  reason: "watch" | "manual" | "remote-node";
  changedPath?: string;
};

type SkillsBumpScope = "workspace-local" | "global";

type SkillsWatchState = {
  watcher: FSWatcher;
  pathsKey: string;
  debounceMs: number;
  timer?: ReturnType<typeof setTimeout>;
  pendingPath?: string;
  pendingScope?: SkillsBumpScope;
};

const log = createSubsystemLogger("gateway/skills");
const listeners = new Set<(event: SkillsChangeEvent) => void>();
const workspaceVersions = new Map<string, number>();
const projectVersions = new Map<string, number>();
const watchers = new Map<string, SkillsWatchState>();
let globalVersion = 0;

export const DEFAULT_SKILLS_WATCH_IGNORED: RegExp[] = [
  /(^|[\\/])\.git([\\/]|$)/,
  /(^|[\\/])node_modules([\\/]|$)/,
  /(^|[\\/])dist([\\/]|$)/,
  // Python virtual environments and caches
  /(^|[\\/])\.venv([\\/]|$)/,
  /(^|[\\/])venv([\\/]|$)/,
  /(^|[\\/])__pycache__([\\/]|$)/,
  /(^|[\\/])\.mypy_cache([\\/]|$)/,
  /(^|[\\/])\.pytest_cache([\\/]|$)/,
  // Build artifacts and caches
  /(^|[\\/])build([\\/]|$)/,
  /(^|[\\/])\.cache([\\/]|$)/,
];

function bumpVersion(current: number): number {
  const now = Date.now();
  return now <= current ? current + 1 : now;
}

function emit(event: SkillsChangeEvent) {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch (err) {
      log.warn(`skills change listener failed: ${String(err)}`);
    }
  }
}

function resolveWatchPaths(workspaceDir: string, config?: PlayerOneConfig): string[] {
  const paths: string[] = [];
  if (workspaceDir.trim()) {
    for (const root of WORKSPACE_SKILL_ROOTS) {
      paths.push(path.join(workspaceDir, root));
    }
  }
  paths.push(resolvePlayerOneManagedSkillsDir());
  paths.push(path.join(os.homedir(), ".agents", "skills"));
  const extraDirsRaw = config?.skills?.load?.extraDirs ?? [];
  const extraDirs = extraDirsRaw
    .map((d) => (typeof d === "string" ? d.trim() : ""))
    .filter(Boolean)
    .map((dir) => resolveUserPath(dir));
  paths.push(...extraDirs);
  const pluginSkillDirs = resolvePluginSkillDirs({ workspaceDir, config });
  paths.push(...pluginSkillDirs);
  return paths;
}

/**
 * The skill roots to watch, as DIRECTORIES.
 *
 * This used to hand chokidar two glob patterns per root, `<root>/SKILL.md` and
 * `<root>/*​/SKILL.md`. Chokidar removed glob support in v4 and the runtime is
 * on 5, so those targets matched nothing: measured against the installed
 * chokidar, `getWatched()` came back `{}` and editing a skill produced zero
 * events. The watcher had been mute for as long as the dependency had been
 * current, and the only test asserted the target STRINGS through a mock, so
 * nothing noticed (#751).
 *
 * Directories plus `depth: 1` reach exactly what the globs meant to: a
 * `SKILL.md` in the root itself, and one in each immediate child. Measured on
 * a real tree, this watches 5 directories where an unbounded recursive watch
 * of the same tree watches 6 and also fires for companion files and anything
 * buried below, which on a tenant's 160+ skill directories is the difference
 * that matters.
 */
function resolveWatchTargets(workspaceDir: string, config?: PlayerOneConfig): string[] {
  const roots = resolveWatchPaths(workspaceDir, config).map((root) => path.resolve(root));
  return Array.from(new Set(roots)).toSorted();
}

/**
 * What the watcher declines to look at.
 *
 * Only ever ignores something it KNOWS is a file. `stats` is undefined on the
 * first pass, so a predicate that answers from the path alone ignores the ROOT
 * itself -- it is a directory whose basename is not `SKILL.md` -- and the
 * watcher then sees nothing at all. That is not hypothetical: it is what the
 * first draft of this fix did, and the probe caught it because the replacement
 * was measured rather than assumed.
 */
export function skillsWatchIgnored(targetPath: string, stats?: Stats): boolean {
  if (DEFAULT_SKILLS_WATCH_IGNORED.some((pattern) => pattern.test(targetPath))) {
    return true;
  }
  return Boolean(stats?.isFile()) && path.basename(targetPath) !== "SKILL.md";
}

export function registerSkillsChangeListener(listener: (event: SkillsChangeEvent) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * True when a changed path lies inside the workspace's OWN skill roots
 * (`<ws>/skills`, `<ws>/.agents/skills`). Only that workspace's watcher sees
 * those paths, and only workspace-local (non-`shareable`) sources load them,
 * so their changes never need to invalidate the shared skill-source caches.
 * Everything else a workspace watcher covers (managed, personal, extra and
 * plugin dirs) feeds the epoch-validated shared cache and stays global.
 */
export function isWorkspaceLocalSkillPath(workspaceDir: string, changedPath: string): boolean {
  const resolved = path.resolve(changedPath);
  for (const root of WORKSPACE_SKILL_ROOTS.map((skillRoot) => path.join(workspaceDir, skillRoot))) {
    // Through the canon API: the roots are built from the agent workspace
    // while the changed path arrives from a watcher whose targets also include
    // `<configHome>/skills`, `~/.agents/skills` and configured extra dirs. Raw,
    // the workspace-local vs global bump scope turned on a spelling
    // coincidence. Strictly inside, as before.
    const rel = relativeWithin(root, resolved);
    if (rel !== null && rel !== "") {
      return true;
    }
  }
  return false;
}

export function bumpSkillsSnapshotVersion(params?: {
  workspaceDir?: string;
  reason?: SkillsChangeEvent["reason"];
  changedPath?: string;
  /**
   * "workspace-local" limits the bump to the named workspace's snapshot
   * version. Sandboxed run preparation rewrites `<ws>/skills` on EVERY run
   * (rm + full recopy), so treating those watcher bursts as global churned
   * the shared caches and re-marked every session's snapshot stale on
   * many-agent tenants -- fleet-wide synchronous re-walks that blocked the
   * event loop long enough for liveness kills (issue #377 follow-on).
   * Anything unproven stays "global": over-invalidating is fine, missing an
   * invalidation is not.
   */
  scope?: SkillsBumpScope;
}): number {
  const workspaceLocal = params?.scope === "workspace-local" && !!params?.workspaceDir;
  if (!workspaceLocal) {
    // Shared skill-source caches (workspace.ts) key on this epoch.
    bumpSkillsInvalidationEpoch();
  }
  const reason = params?.reason ?? "manual";
  const changedPath = params?.changedPath;
  if (params?.workspaceDir) {
    const current = workspaceVersions.get(params.workspaceDir) ?? 0;
    const next = bumpVersion(current);
    workspaceVersions.set(params.workspaceDir, next);
    emit({ workspaceDir: params.workspaceDir, reason, changedPath });
    return next;
  }
  globalVersion = bumpVersion(globalVersion);
  emit({ reason, changedPath });
  return globalVersion;
}

/**
 * A change in one project's skill libraries (#854). Those libraries load
 * uncached and only for sessions in that project or a project below it (whose
 * scope carries its id), so the change moves that project's snapshot version
 * and nothing shared: no epoch bump, no global one.
 */
export function bumpProjectSkillsSnapshotVersion(projectId: string): number {
  const next = bumpVersion(projectVersions.get(projectId) ?? 0);
  projectVersions.set(projectId, next);
  emit({ projectId, reason: "manual" });
  return next;
}

/**
 * The version a session's skills snapshot must be at least: the global one,
 * its workspace's, and that of every project in its project skill scope
 * (#854). `projectIds` is the scope's ids (`ProjectSkillScope.ids`), so a
 * change in any layer's library makes the snapshot stale.
 */
export function getSkillsSnapshotVersion(workspaceDir?: string, projectIds: readonly string[] = []): number {
  const project = Math.max(0, ...projectIds.map((projectId) => projectVersions.get(projectId) ?? 0));
  if (!workspaceDir) {
    return Math.max(globalVersion, project);
  }
  const local = workspaceVersions.get(workspaceDir) ?? 0;
  return Math.max(globalVersion, local, project);
}

export function ensureSkillsWatcher(params: { workspaceDir: string; config?: PlayerOneConfig }) {
  const workspaceDir = params.workspaceDir.trim();
  if (!workspaceDir) {
    return;
  }
  const watchEnabled = params.config?.skills?.load?.watch !== false;
  const debounceMsRaw = params.config?.skills?.load?.watchDebounceMs;
  const debounceMs =
    typeof debounceMsRaw === "number" && Number.isFinite(debounceMsRaw) ? Math.max(0, debounceMsRaw) : 250;

  const existing = watchers.get(workspaceDir);
  if (!watchEnabled) {
    if (existing) {
      watchers.delete(workspaceDir);
      if (existing.timer) {
        clearTimeout(existing.timer);
      }
      void existing.watcher.close().catch(() => {});
    }
    return;
  }

  const watchTargets = resolveWatchTargets(workspaceDir, params.config);
  const pathsKey = watchTargets.join("|");
  if (existing && existing.pathsKey === pathsKey && existing.debounceMs === debounceMs) {
    return;
  }
  if (existing) {
    watchers.delete(workspaceDir);
    if (existing.timer) {
      clearTimeout(existing.timer);
    }
    void existing.watcher.close().catch(() => {});
  }

  const watcher = chokidar.watch(watchTargets, {
    ignoreInitial: true,
    // `<root>/SKILL.md` and `<root>/<skill>/SKILL.md`, and nothing deeper. A
    // skill's companion files, its `node_modules` and any dataset it ships are
    // never watched, which is what keeps a tenant's 160+ skill directories on
    // a network volume affordable.
    depth: 1,
    awaitWriteFinish: {
      stabilityThreshold: debounceMs,
      pollInterval: 100,
    },
    ignored: skillsWatchIgnored,
  });

  const state: SkillsWatchState = { watcher, pathsKey, debounceMs };

  const schedule = (changedPath?: string) => {
    // Watching directories means directory-shaped events arrive too. A new
    // skill folder shows up as its own event AND as the `add` of the
    // `SKILL.md` inside it, so keying on the file loses nothing and keeps a
    // companion-file write from invalidating every snapshot on the instance.
    if (changedPath && path.basename(changedPath) !== "SKILL.md") {
      return;
    }
    state.pendingPath = changedPath ?? state.pendingPath;
    // A debounce window coalesces many events into one bump, so the burst is
    // workspace-local only if EVERY path in it was; one shared-dir or unknown
    // path escalates the whole burst to a global bump.
    const scope: SkillsBumpScope =
      changedPath && isWorkspaceLocalSkillPath(workspaceDir, changedPath) ? "workspace-local" : "global";
    if (state.pendingScope !== "global") {
      state.pendingScope = scope;
    }
    if (state.timer) {
      clearTimeout(state.timer);
    }
    state.timer = setTimeout(() => {
      const pendingPath = state.pendingPath;
      const pendingScope = state.pendingScope ?? "global";
      state.pendingPath = undefined;
      state.pendingScope = undefined;
      state.timer = undefined;
      bumpSkillsSnapshotVersion({
        workspaceDir,
        reason: "watch",
        changedPath: pendingPath,
        scope: pendingScope,
      });
    }, debounceMs);
  };

  watcher.on("add", (p) => schedule(p));
  watcher.on("change", (p) => schedule(p));
  watcher.on("unlink", (p) => schedule(p));
  watcher.on("error", (err) => {
    log.warn(`skills watcher error (${workspaceDir}): ${String(err)}`);
  });

  watchers.set(workspaceDir, state);
}
