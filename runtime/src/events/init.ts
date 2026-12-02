import * as fs from "node:fs";
import * as nodePath from "node:path";
import { resolvePlayerOneBundledSkillsDir } from "../canon/bundled-content-dir.js";
import { relativeWithin, resolvePlayerOneConfigPath, resolvePlayerOneManagedSkillsDir } from "../canon/paths.js";
import { bootOpenLateStep, bootTimeSync } from "../infra/boot-profiler.js";
import { waitForPublishedBootWindowToClear } from "../infra/boot-window.js";
import { initializeDomainEventBus, registerDomainEventSink } from "../infra/domain-events/bus.js";
import { emitAgentsUpdated, emitSkillsUpdated } from "../infra/domain-events/publishers.js";
import { createDomainEventStoreSink } from "../infra/domain-events/store.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";
import { createSearchIndexerSink } from "../search/search-indexer.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { watchDirectory, type DirWatcherHandle } from "./native-dir-watcher.js";
import { createWorkspaceSyncSink } from "./workspace-sync.js";
import { startWorkspaceWatcher, type WorkspaceWatcherStats } from "./workspace-watcher.js";

/**
 * The late boot step a skill root's initial attach runs under, from
 * `watchDirectory` to its `ready` promise: post-ready work, named while it
 * runs like the workspace watch's (#64).
 */
export const SKILLS_WATCH_SCAN_STEP = "skills-watch:initial-scan";

/**
 * Boot state, on a `resolveGlobalSingleton` slot rather than in module scope.
 *
 * The plugin's boot calls `initializePluginEvents` through
 * `player-one/plugin-sdk/player-one-search`, which the plugin loader compiles in a registry
 * of its own: this module is evaluated TWICE, and a module-scoped `initialized`
 * would let the second graph run the whole wiring again -- a second event bus
 * initialisation, a second copy of every sink, every domain event indexed
 * twice, and a second set of inotify watches against a per-uid budget shared
 * across containers. `watcherInstance` is in the same record because
 * `getReindexSchedulerStats` is read from the graph that did NOT start the
 * watcher (`rpc/search-events.ts` and the `search_index_status` tool), and a
 * per-graph copy would answer null forever.
 */
type EventsBootState = {
  initialized: boolean;
  watcherInstance: { stop: () => void; stats: () => WorkspaceWatcherStats } | null;
  skillWatchers: DirWatcherHandle[];
  /**
   * Closes the initial-scan step of each skill watch still walking, so a
   * dispose before `ready` does not leave the step open. Optional for a state
   * built by an older evaluation.
   */
  skillScanEnds?: Array<() => void>;
  skillDebounceTimer: ReturnType<typeof setTimeout> | null;
  agentConfigDebounceTimer: ReturnType<typeof setTimeout> | null;
  agentConfigWatcher: fs.FSWatcher | null;
  /**
   * Which initialisation the pending skill-watch start belongs to. The start
   * waits for the boot (`scheduleSkillWatchers`), and a reload or a dispose
   * in between must not let an old start run. Optional for a state built by
   * an older evaluation.
   */
  skillWatchGeneration?: number;
};

const EVENTS_BOOT_STATE_KEY = Symbol.for("player-one.events.plugin-boot");

const state = resolveGlobalSingleton<EventsBootState>(EVENTS_BOOT_STATE_KEY, () => ({
  initialized: false,
  watcherInstance: null,
  skillWatchers: [],
  skillDebounceTimer: null,
  agentConfigDebounceTimer: null,
  agentConfigWatcher: null,
}));

/** Drop the boot state. For tests only; `vi.resetModules()` hands back a fresh
 *  module but the same singleton. Deliberately not on the seam. */
export function resetPluginEventsForTests(): void {
  // Stopped, not only dropped: its first watch waits for the boot, and a
  // dropped instance would still start it once that wait ends.
  state.watcherInstance?.stop();
  for (const watcher of state.skillWatchers) {
    void watcher.close();
  }
  for (const endScan of state.skillScanEnds?.splice(0) ?? []) {
    endScan();
  }
  state.agentConfigWatcher?.close();
  if (state.skillDebounceTimer) {
    clearTimeout(state.skillDebounceTimer);
  }
  if (state.agentConfigDebounceTimer) {
    clearTimeout(state.agentConfigDebounceTimer);
  }
  state.initialized = false;
  state.watcherInstance = null;
  state.skillWatchers = [];
  state.skillDebounceTimer = null;
  state.agentConfigDebounceTimer = null;
  state.agentConfigWatcher = null;
}

export function initializePluginEvents(
  api: Pick<PlayerOnePluginApi, "logger"> & { watchIgnore?: readonly string[] },
): void {
  if (state.initialized) {
    return;
  }
  state.initialized = true;

  bootTimeSync("events:domain-bus+sinks", () => {
    initializeDomainEventBus(api.logger);
    registerDomainEventSink(createDomainEventStoreSink());
    registerDomainEventSink(createWorkspaceSyncSink(api.logger));

    const searchSink = createSearchIndexerSink(api.logger);
    if (searchSink) {
      registerDomainEventSink(searchSink);
    }
  });

  // The first walk of the workspace tree waits for the boot to be over; a
  // workspace created meanwhile is watched straight away (`startWorkspaceWatcher`).
  state.watcherInstance = bootTimeSync("events:workspace-watcher", () =>
    startWorkspaceWatcher(api.logger, {
      waitForBootWindow: () => waitForPublishedBootWindowToClear(),
      watchIgnore: api.watchIgnore,
    }),
  );

  // Emit startup events so the search indexer picks up any changes
  // that happened while the runtime was down. Delayed to let the
  // search indexer service finish starting.
  setTimeout(() => {
    bootTimeSync("events:startup-emit", () => {
      api.logger.info("[events] emitting startup agents.updated + skills.updated");
      emitAgentsUpdated({ action: "startup" });
      emitSkillsUpdated({ action: "startup" });
    });
  }, 15_000);

  // Watch skill directories for changes, once the boot is over.
  bootTimeSync("events:skill-watchers", () => void scheduleSkillWatchers(api.logger));

  // Watch agent config for changes
  bootTimeSync("events:agent-config-watcher", () => startAgentConfigWatcher(api.logger));
}
export function getReindexSchedulerStats(): WorkspaceWatcherStats | null {
  return state.watcherInstance?.stats() ?? null;
}

// ---------------------------------------------------------------------------
// Skill directory watcher
// ---------------------------------------------------------------------------

const SKILL_DEBOUNCE_MS = 10_000;

function resolveSkillRoots(): string[] {
  const roots = new Set<string>();
  const homeDir = process.env.HOME || process.env.USERPROFILE || "";

  // Global skills directory
  roots.add(resolvePlayerOneManagedSkillsDir());
  if (homeDir) {
    roots.add(nodePath.join(homeDir, ".agents", "skills"));
  }

  // The skills the plugin SHIPS. This was `import.meta.url` plus `..` while
  // this file lived inside the plugin bundle; from the runtime that resolves
  // `runtime/src/skills`, which exists nowhere, and the miss is silent. The
  // canon answers for all three install layouts instead.
  const extensionDir = resolvePlayerOneBundledSkillsDir();
  if (fs.existsSync(extensionDir)) {
    roots.add(extensionDir);
  }

  return [...roots].filter((root) => fs.existsSync(root));
}

/**
 * Start the skill watchers after the boot: readiness published, then a quiet
 * loop, each capped. A chokidar watch walks its whole tree first, on the main
 * thread (see `startWorkspaceWatcher`), and these trees are every bundled and
 * synced skill; started at the plugin load, that walk ran alongside the boot
 * steps the readiness marker waits for (#878), and the boot's own skill sync
 * then fired change events at it. `deps.wait` is for tests.
 */
export function scheduleSkillWatchers(
  logger?: PlayerOnePluginApi["logger"],
  deps: { wait?: () => Promise<unknown> } = {},
): Promise<void> {
  const generation = (state.skillWatchGeneration ?? 0) + 1;
  state.skillWatchGeneration = generation;
  const wait = deps.wait ?? (() => waitForPublishedBootWindowToClear());
  return wait().then(
    () => {
      if (state.initialized && state.skillWatchGeneration === generation) {
        startSkillWatchers(logger);
      }
    },
    () => undefined,
  );
}

function startSkillWatchers(logger?: PlayerOnePluginApi["logger"]): void {
  const roots = resolveSkillRoots();
  for (const root of roots) {
    // Opened before the watch attaches so any late boot delay is attributed (#64).
    const endScan = bootOpenLateStep(SKILLS_WATCH_SCAN_STEP);
    try {
      const resolvedRoot = nodePath.resolve(root);
      const watcher = watchDirectory({
        root: resolvedRoot,
        logger,
        onBatch: (events) => {
          let matchedFilename: string | null = null;
          for (const ev of events) {
            const isSkillFile = nodePath.basename(ev.path) === "SKILL.md";
            // A skill installed by moving/deleting its folder reports folder
            // events; treat directory create/delete under a skill root as a
            // skills change as well so moved skill folders always refresh.
            const isFolderLifecycle = ev.isDirectory === true && (ev.type === "create" || ev.type === "delete");
            if (!isSkillFile && !isFolderLifecycle) {
              continue;
            }
            const rel = relativeWithin(resolvedRoot, ev.path, { realpath: false });
            matchedFilename = rel ?? nodePath.basename(ev.path);
          }
          if (!matchedFilename) {
            return;
          }
          const filename = matchedFilename;
          if (state.skillDebounceTimer) {
            clearTimeout(state.skillDebounceTimer);
          }
          state.skillDebounceTimer = setTimeout(() => {
            state.skillDebounceTimer = null;
            logger?.info?.(`[events] skill file changed: ${filename} in ${root}`);
            emitSkillsUpdated({ action: "file_change", root, filename });
          }, SKILL_DEBOUNCE_MS);
        },
        onError: (err) => {
          logger?.warn?.(`[events] skill watcher error root=${root}: ${err.message}`);
        },
      });
      (state.skillScanEnds ??= []).push(endScan);
      void watcher.ready.then(() => {
        endScan();
      });
      state.skillWatchers.push(watcher);
      logger?.info?.(`[events] watching skills root=${root}`);
    } catch (err) {
      endScan();
      logger?.warn?.(
        `[events] failed to watch skills root=${root}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Agent config watcher
// ---------------------------------------------------------------------------

const AGENT_CONFIG_DEBOUNCE_MS = 10_000;

function startAgentConfigWatcher(logger?: PlayerOnePluginApi["logger"]): void {
  const configPath = resolvePlayerOneConfigPath();
  if (!fs.existsSync(configPath)) {
    return;
  }

  try {
    state.agentConfigWatcher = fs.watch(configPath, (eventType) => {
      if (eventType !== "change") {
        return;
      }
      if (state.agentConfigDebounceTimer) {
        clearTimeout(state.agentConfigDebounceTimer);
      }
      state.agentConfigDebounceTimer = setTimeout(() => {
        state.agentConfigDebounceTimer = null;
        logger?.info?.("[events] 1p.json changed, emitting agents.updated");
        emitAgentsUpdated({ action: "config_change" });
      }, AGENT_CONFIG_DEBOUNCE_MS);
    });
    state.agentConfigWatcher.on("error", (err) => {
      logger?.warn?.(`[events] agent config watcher error: ${err.message}`);
    });
    logger?.info?.(`[events] watching agent config: ${configPath}`);
  } catch (err) {
    logger?.warn?.(`[events] failed to watch agent config: ${err instanceof Error ? err.message : String(err)}`);
  }
}
