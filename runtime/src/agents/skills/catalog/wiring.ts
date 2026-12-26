/**
 * Process-wide SkillCatalog wiring: registers the real source roots (resolved
 * through the central path helpers), warm-boots from the persisted snapshot,
 * feeds the skills invalidation epoch on change, and runs the authoritative
 * signature sweep as a job on the gateway's maintenance scheduler (#13).
 * Consumers (runtime or plugin via the SDK) call ensureSkillCatalog() and do
 * pure lookups; nothing here runs per turn.
 */

import * as fsp from "node:fs/promises";
import * as path from "node:path";
import {
  resolvePlayerOneConfigHome,
  resolvePlayerOneCustomSkillsDir,
  resolvePlayerOneManagedSkillsDir,
} from "../../../canon/paths.js";
import { resolveStateDir } from "../../../config/paths.js";
import { registerMaintenanceJob } from "../../../gateway/maintenance-scheduler.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { bumpSkillsInvalidationEpoch } from "../invalidation-epoch.js";
import {
  bumpProjectSkillsSnapshotVersion,
  bumpSkillsSnapshotVersion,
  registerSkillsChangeListener,
} from "../refresh.js";
import { SkillCatalog, sourceKey } from "./service.js";
import type { CatalogEntry, ResolveContext, SourceId } from "./types.js";

export const SKILL_CATALOG_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/**
 * The skills trees are populated by skills-sync under the USER CONFIG HOME
 * (~/.1p). Do NOT use runtime's CONFIG_DIR here: resolveConfigDir
 * returns PLAYER_ONE_STATE_DIR when set, which on k8s is /data/state -- a root
 * that holds no skills. The roots must resolve the way their writer does.
 * (Found live on a container tenant: catalog ready with entries=0, sources=14
 * -- six empty fixed roots plus the eight dirs of /data/state/workspaces.)
 *
 * The managed root itself is `canon/paths.ts`'s since #751, because the three
 * readers that did derive it from CONFIG_DIR were all reading an empty tree.
 */
function skillsHome(): string {
  return resolvePlayerOneConfigHome();
}

/** Agent workspaces root: the runtime honors PLAYER_ONE_WORKSPACE_DIR on k8s. */
function workspacesRoot(): string {
  const env = process.env.PLAYER_ONE_WORKSPACE_DIR?.trim();
  return env ? env : path.join(skillsHome(), "workspaces");
}

/** Shipped role dirs; matches the trees skills-sync maintains. */
const ROLE_NAMES = ["main", "sandbox", "worker"] as const;

/**
 * ONE catalog per process, not one per module graph.
 *
 * The plugin reaches this module through `player-one/plugin-sdk/player-one-skills` ->
 * `agents/skills/resolution.ts`, and the loader evaluates that graph
 * separately from the runtime's. In module scope these three would be
 * duplicated: the boot scan would run twice, two sweeps would run for the life
 * of the process, both halves would write the same snapshot file, and
 * `resetSkillCatalogForTest` would clear only the one its caller holds.
 * Measured, not assumed -- `wiring.plugin-graph-singleton.test.ts` counts the
 * `[skill-catalog] ready` line and saw two before this slot existed.
 */
const CATALOG_STATE_KEY = Symbol.for("player-one.agents.skills.catalog.wiring-state");

const state = resolveGlobalSingleton<{
  instance: SkillCatalog | null;
  initPromise: Promise<SkillCatalog> | null;
  /** Takes the sweep off the maintenance scheduler; null while it is not on it. */
  unregisterSweep: (() => void) | null;
  /** Disconnects the skill-watcher dirty listener on test reset/shutdown. */
  unregisterChangeListener: (() => void) | null;
  /** Guards against re-dirtying sources from our own `invalidateForCatalogChange` bumps. */
  suppressingSelfChange: boolean;
}>(CATALOG_STATE_KEY, () => ({
  instance: null,
  initPromise: null,
  unregisterSweep: null,
  unregisterChangeListener: null,
  suppressingSelfChange: false,
}));

/**
 * One signature sweep of whichever catalog is current. Nothing to do until
 * `ensureSkillCatalog` has built one. Awaited by the scheduler, so a sweep
 * never overlaps the next and a failed one is logged rather than lost.
 */
async function sweepSkillCatalog(): Promise<void> {
  const catalog = state.instance;
  if (!catalog) {
    return;
  }
  const changed = await catalog.sweep({ dirtyOnly: true });
  if (changed.length > 0) {
    console.log(`[skill-catalog] sweep refreshed: ${changed.join(", ")}`);
  }
}

function subscribeSkillWatchers(): void {
  if (state.unregisterChangeListener) {
    return;
  }
  state.unregisterChangeListener = registerSkillsChangeListener((event) => {
    if (state.suppressingSelfChange) {
      return;
    }
    const catalog = state.instance;
    if (!catalog) {
      return;
    }
    if (event.projectId) {
      catalog.markProjectDirty(event.projectId);
      return;
    }
    if (event.changedPath) {
      if (catalog.markDirtyByPath(event.changedPath)) {
        return;
      }
      if (event.workspaceDir) {
        catalog.markWorkspaceDirty(event.workspaceDir);
        return;
      }
      catalog.markAllDirty();
      return;
    }
    if (event.workspaceDir) {
      catalog.markWorkspaceDirty(event.workspaceDir);
      return;
    }
    catalog.markAllDirty();
  });
}

/**
 * Puts the sweep on the gateway's maintenance scheduler, once per process: first
 * run five minutes after the first `ensureSkillCatalog`, then every five
 * minutes, never in the same tick as another maintenance job. The scheduler
 * hands it on across an in-process restart, and the catalog it sweeps is built
 * once per process.
 */
function scheduleSkillCatalogSweep(): void {
  if (state.unregisterSweep) {
    return;
  }
  // Called on a lookup's path: a refusal costs the sweep, never the lookup.
  try {
    state.unregisterSweep = registerMaintenanceJob({
      name: "skill-catalog-sweep",
      label: "Skill catalogue refresh",
      description: "Picks up skills that were added, changed or removed on disk.",
      intervalMs: SKILL_CATALOG_SWEEP_INTERVAL_MS,
      run: sweepSkillCatalog,
    });
  } catch (err) {
    console.warn(
      `[skill-catalog] sweep not scheduled, so skill changes on disk wait for a restart: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function registerFixedSources(catalog: SkillCatalog): void {
  const roots: Array<{ ref: Parameters<typeof sourceKey>[0]; rootDir: string }> = [
    { ref: { kind: "bundled" }, rootDir: resolvePlayerOneManagedSkillsDir() },
    { ref: { kind: "child" }, rootDir: path.join(skillsHome(), "skill-data") },
    ...ROLE_NAMES.map((role) => ({
      ref: { kind: "role", role },
      rootDir: path.join(skillsHome(), `skills-${role}`),
    })),
    { ref: { kind: "custom" }, rootDir: resolvePlayerOneCustomSkillsDir() },
  ];
  for (const { ref, rootDir } of roots) {
    catalog.registerSource({ key: sourceKey(ref), ref: ref as CatalogEntry["source"], rootDir });
  }
}

async function registerWorkspaceSources(catalog: SkillCatalog): Promise<void> {
  const root = workspacesRoot();
  let names: string[] = [];
  try {
    const dirents = await fsp.readdir(root, { withFileTypes: true });
    names = dirents.filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => d.name);
  } catch {
    return; // no workspaces yet
  }
  for (const agentId of names) {
    const ref = { kind: "workspace" as const, agentId };
    catalog.registerSource({
      key: sourceKey(ref),
      ref,
      rootDir: path.join(root, agentId, "skills"),
    });
  }
}

async function registerProjectSources(catalog: SkillCatalog): Promise<void> {
  // Project bundles live under <state>/projects/<projectId>/<library>/ (the
  // runtime skills-store owns writes there). Register both libraries per
  // existing project; projects created after boot are picked up by the next
  // init (restart) until write-path registration lands with the store cutover.
  const projectsRoot = path.join(resolveStateDir(), "projects");
  let ids: string[] = [];
  try {
    const dirents = await fsp.readdir(projectsRoot, { withFileTypes: true });
    ids = dirents.filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => d.name);
  } catch {
    return; // no projects tree yet (lazily created on first project-skill write)
  }
  for (const projectId of ids) {
    for (const library of ["skills", "skill-data"] as const) {
      const ref = { kind: "project" as const, projectId, library };
      catalog.registerSource({
        key: sourceKey(ref),
        ref,
        rootDir: path.join(projectsRoot, projectId, library),
      });
    }
  }
}

/**
 * What a catalog change invalidates.
 *
 * Both counters, for any shared source: the epoch invalidates the shared list
 * caches in `workspace.ts`; the snapshot version invalidates per-session
 * skillsSnapshots, which is what lets the plugin's boot-time
 * clear-every-session sweep retire (a deploy-changed tree is detected by the
 * catalog's first sweep and bumps this globally, so stale snapshots
 * self-invalidate).
 *
 * A change confined to workspace and project sources is scoped to those
 * workspaces and projects, the rule `refresh.ts` already applies to a watcher
 * event under `<ws>/skills`.
 * Only non-`shareable` loads read a workspace's own `skills/`, so a global
 * bump for one bought nothing and cost every agent a synchronous re-walk of
 * the shared roots on its next turn: the bundled root alone is 171 skills,
 * about 110 ms of blocked loop on a hosted runner. And it happened on the
 * turn path, since the catalog first sees an agent's workspace when a turn
 * resolves a skill in it (#843).
 */
function invalidateForCatalogChange(changed: readonly SourceId[]): void {
  // A project's libraries are scoped the same way (#854): they load uncached
  // (`player-one-project` is not `shareable`) and only for a session in that
  // project or one below it, whose scope reads the project's snapshot version
  // with its workspace's.
  // A project change used to reach every agent: all of them re-walked the
  // bundled root on their next turn for a library none of them but the
  // project's sessions read.
  state.suppressingSelfChange = true;
  try {
    const scoped = (source: SourceId) => source.ref.kind === "workspace" || source.ref.kind === "project";
    if (changed.length > 0 && changed.every(scoped)) {
      for (const source of changed) {
        if (source.ref.kind === "project" && source.ref.projectId) {
          bumpProjectSkillsSnapshotVersion(source.ref.projectId);
        }
      }
      const workspaces = changed.filter((source) => source.ref.kind === "workspace");
      for (const workspaceDir of new Set(workspaces.map((source) => path.dirname(source.rootDir)))) {
        bumpSkillsSnapshotVersion({ workspaceDir, scope: "workspace-local" });
      }
      return;
    }
    bumpSkillsInvalidationEpoch();
    bumpSkillsSnapshotVersion();
  } finally {
    state.suppressingSelfChange = false;
  }
}

/** Initialize (idempotent). Warm-boots from snapshot, logs the parity line. */
export function ensureSkillCatalog(): Promise<SkillCatalog> {
  if (state.initPromise) {
    return state.initPromise;
  }
  subscribeSkillWatchers();
  if (process.env.VITEST !== "true") {
    scheduleSkillCatalogSweep();
  }
  state.initPromise = (async () => {
    const catalog = new SkillCatalog({
      // Dedicated state subdir: on bare metal the state dir IS the config
      // home, so "skills/" would land the snapshot inside the shipped
      // universal source root, which deploys wipe and skills-sync prunes.
      snapshotPath: path.join(resolveStateDir(), "skill-catalog", "catalog.json"),
      onChange: invalidateForCatalogChange,
    });
    registerFixedSources(catalog);
    await registerWorkspaceSources(catalog);
    await registerProjectSources(catalog);
    const startedAt = Date.now();
    const { reused, rescanned } = await catalog.loadSnapshotAndValidate();
    const entries = catalog.allEntries();
    console.log(
      `[skill-catalog] ready in ${Date.now() - startedAt}ms: entries=${entries.length} sources=${catalog.listSources().length} reused=${reused.length} rescanned=${rescanned.length}`,
    );
    state.instance = catalog;
    return catalog;
  })();
  return state.initPromise;
}

/** Test/shutdown hook: the sweep leaves the maintenance scheduler with the catalog. */
export function resetSkillCatalogForTest(): void {
  state.unregisterSweep?.();
  state.unregisterSweep = null;
  state.unregisterChangeListener?.();
  state.unregisterChangeListener = null;
  state.suppressingSelfChange = false;
  state.instance = null;
  state.initPromise = null;
}

/**
 * Turn-path helper for the plugin cutover: the winning WORKSPACE body for an
 * agent's skill, as a path, or null when no workspace body exists. Registers a
 * workspace source on first sight (an agent created after boot), refreshing
 * only that one root. Never scans on the turn path beyond that first sight.
 */
export async function catalogWorkspaceSkillFileByDir(workspaceDir: string, skillName: string): Promise<string | null> {
  const { catalog, agentId } = await workspaceSource(workspaceDir);
  const winner = catalog.resolve(skillName, { agentId });
  if (winner && winner.source.kind === "workspace" && winner.source.agentId === agentId) {
    return winner.skillFile;
  }
  return null;
}

/**
 * Rescan one workspace's `skills/` root now, ahead of the sweep. True when the
 * catalog changed. For an explicit load that missed (#711): the cost is one
 * listing of that root, and the entry then exists for every later consumer
 * rather than only for the call that noticed it was missing.
 */
export async function catalogRefreshWorkspaceSource(workspaceDir: string): Promise<boolean> {
  const { catalog, key } = await workspaceSource(workspaceDir);
  return catalog.refreshSource(key);
}

/** The catalog with this workspace registered as a source (scanned on first sight). */
async function workspaceSource(workspaceDir: string): Promise<{ catalog: SkillCatalog; agentId: string; key: string }> {
  const catalog = await ensureSkillCatalog();
  const agentId = path.basename(path.resolve(workspaceDir));
  const ref = { kind: "workspace" as const, agentId };
  const key = sourceKey(ref);
  if (!catalog.listSources().some((s) => s.key === key)) {
    catalog.registerSource({ key, ref, rootDir: path.join(path.resolve(workspaceDir), "skills") });
    await catalog.refreshSource(key);
  }
  return { catalog, agentId, key };
}

/** Pure lookup passthroughs for later phases (search, hints, notes). */
export async function catalogResolve(skillName: string, ctx: ResolveContext): Promise<CatalogEntry | null> {
  const catalog = await ensureSkillCatalog();
  return catalog.resolve(skillName, ctx);
}

/**
 * The guide skill this caller gets for a tool (`metadata.player-one.guides`),
 * by name with its SKILL.md size, or null. A map read on the catalogue's
 * guide index (`SkillCatalog.guideFor`); the body is loaded, when it is sent,
 * by name through the same resolution `skills_load` uses.
 */
export async function catalogGuideFor(
  tool: string,
  ctx: ResolveContext,
): Promise<{ name: string; sizeBytes: number } | null> {
  const catalog = await ensureSkillCatalog();
  const entry = catalog.guideFor(tool, ctx);
  return entry ? { name: entry.name, sizeBytes: entry.size } : null;
}
