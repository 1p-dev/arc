import * as fs from "node:fs";
import * as nodePath from "node:path";
import { fileURLToPath } from "node:url";
import chokidar, { type FSWatcher as ChokidarWatcher } from "chokidar";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { initializeDomainEventBus, registerDomainEventSink } from "./bus.js";
import { startWorkspaceWatcher, type WorkspaceWatcherStats } from "./workspace-watcher.js";
import { createSearchIndexerSink } from "./search-indexer.js";
import { createDomainEventStoreSink } from "./store.js";
import { createWorkspaceSyncSink } from "./workspace-sync.js";
import { emitAgentsUpdated, emitSkillsUpdated } from "./publishers.js";
import { scheduleRefreshByPath } from "../message-offset-index.js";
import { bootTimeSync } from "../boot/boot-profiler.js";

// Recursive watchers on skill / session trees consume one kernel inotify
// watch per subdirectory. Without filtering, descending into `.git/`,
// `node_modules/`, etc. exhausts the per-uid `max_user_watches` budget
// (shared across containers running as the same uid on the same node).
// Same ignore set as workspace-watcher.ts.
const WATCH_IGNORED: RegExp[] = [
  /(^|[/\\])\../,
  /(^|[/\\])node_modules([/\\]|$)/,
];

let initialized = false;
let watcherInstance: { stop: () => void; stats: () => WorkspaceWatcherStats } | null = null;
let skillWatchers: ChokidarWatcher[] = [];
let sessionWatcher: ChokidarWatcher | null = null;

export function initializePluginEvents(api: OpenClawPluginApi): void {
  if (initialized) return;
  initialized = true;

  bootTimeSync("events:domain-bus+sinks", () => {
    initializeDomainEventBus(api.logger);
    registerDomainEventSink(createDomainEventStoreSink());
    registerDomainEventSink(createWorkspaceSyncSink(api.logger));

    const searchSink = createSearchIndexerSink(api.logger);
    if (searchSink) {
      registerDomainEventSink(searchSink);
    }
  });

  watcherInstance = bootTimeSync("events:workspace-watcher", () => startWorkspaceWatcher(api.logger));

  // Emit startup events so the search indexer picks up any changes
  // that happened while the gateway was down. Delayed to let the
  // search indexer service finish starting.
  setTimeout(() => {
    bootTimeSync("events:startup-emit", () => {
      api.logger.info("[events] emitting startup agents.updated + skills.updated");
      emitAgentsUpdated({ action: "startup" });
      emitSkillsUpdated({ action: "startup" });
    });
  }, 15_000);

  // Watch skill directories for changes
  bootTimeSync("events:skill-watchers", () => startSkillWatchers(api.logger));

  // Watch agent config for changes
  bootTimeSync("events:agent-config-watcher", () => startAgentConfigWatcher(api.logger));

  // Watch session transcripts to keep the chat-history byte-offset index warm.
  bootTimeSync("events:session-watcher", () => startSessionTranscriptWatcher(api.logger));
}

export function getReindexSchedulerStats(): WorkspaceWatcherStats | null {
  return watcherInstance?.stats() ?? null;
}

// ---------------------------------------------------------------------------
// Skill directory watcher
// ---------------------------------------------------------------------------

const SKILL_DEBOUNCE_MS = 10_000;
let skillDebounceTimer: ReturnType<typeof setTimeout> | null = null;

function resolveSkillRoots(): string[] {
  const roots = new Set<string>();
  const homeDir = process.env.HOME || process.env.USERPROFILE || "";

  // Global skills directory
  if (homeDir) {
    roots.add(nodePath.join(homeDir, ".openclaw", "skills"));
    roots.add(nodePath.join(homeDir, ".agents", "skills"));
  }

  // Extension skills (plugin's own skills directory)
  const thisDir = nodePath.dirname(fileURLToPath(import.meta.url));
  const extensionDir = nodePath.resolve(thisDir, "..", "..", "skills");
  if (fs.existsSync(extensionDir)) {
    roots.add(extensionDir);
  }

  return [...roots].filter((root) => fs.existsSync(root));
}

function startSkillWatchers(logger?: OpenClawPluginApi["logger"]): void {
  const roots = resolveSkillRoots();
  for (const root of roots) {
    try {
      const watcher = chokidar.watch(root, {
        ignored: WATCH_IGNORED,
        ignoreInitial: true,
        persistent: true,
        awaitWriteFinish: false,
      });
      watcher.on("all", (eventType: string, changedPath: string) => {
        if (eventType === "ready" || eventType === "raw" || eventType === "error") return;
        // Only care about SKILL.md changes
        if (nodePath.basename(changedPath) !== "SKILL.md") return;
        const filename = nodePath.relative(root, changedPath);

        if (skillDebounceTimer) clearTimeout(skillDebounceTimer);
        skillDebounceTimer = setTimeout(() => {
          skillDebounceTimer = null;
          logger?.info?.(`[events] skill file changed: ${filename} in ${root}`);
          emitSkillsUpdated({ action: "file_change", root, filename });
        }, SKILL_DEBOUNCE_MS);
      });
      watcher.on("error", (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        logger?.warn?.(`[events] skill watcher error root=${root}: ${message}`);
      });
      skillWatchers.push(watcher);
      logger?.info?.(`[events] watching skills root=${root}`);
    } catch (err) {
      logger?.warn?.(`[events] failed to watch skills root=${root}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Agent config watcher
// ---------------------------------------------------------------------------

const AGENT_CONFIG_DEBOUNCE_MS = 10_000;
let agentConfigDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let agentConfigWatcher: fs.FSWatcher | null = null;

function startAgentConfigWatcher(logger?: OpenClawPluginApi["logger"]): void {
  // Resolve the config path the way openclaw does (openclaw
  // src/config/paths.ts -> resolveCanonicalConfigPath): OPENCLAW_CONFIG_PATH
  // wins, else $OPENCLAW_STATE_DIR/openclaw.json, else $HOME/.openclaw/openclaw.json.
  // This previously hardcoded $HOME, so on k8s (where the gateway reads
  // $OPENCLAW_STATE_DIR/openclaw.json) it watched the wrong file and never
  // emitted agents.updated on config changes.
  const homeDir = process.env.HOME || process.env.USERPROFILE || "";
  const stateDir = process.env.OPENCLAW_STATE_DIR?.trim() || nodePath.join(homeDir, ".openclaw");
  const configPath = process.env.OPENCLAW_CONFIG_PATH?.trim() || nodePath.join(stateDir, "openclaw.json");
  if (!fs.existsSync(configPath)) return;

  try {
    agentConfigWatcher = fs.watch(configPath, (eventType) => {
      if (eventType !== "change") return;
      if (agentConfigDebounceTimer) clearTimeout(agentConfigDebounceTimer);
      agentConfigDebounceTimer = setTimeout(() => {
        agentConfigDebounceTimer = null;
        logger?.info?.("[events] openclaw.json changed, emitting agents.updated");
        emitAgentsUpdated({ action: "config_change" });
      }, AGENT_CONFIG_DEBOUNCE_MS);
    });
    agentConfigWatcher.on("error", (err) => {
      logger?.warn?.(`[events] agent config watcher error: ${err.message}`);
    });
    logger?.info?.(`[events] watching agent config: ${configPath}`);
  } catch (err) {
    logger?.warn?.(`[events] failed to watch agent config: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Session transcript watcher -- keeps the chat-history byte-offset index warm
// ---------------------------------------------------------------------------

function startSessionTranscriptWatcher(logger?: OpenClawPluginApi["logger"]): void {
  // Sessions live under <stateDir>/agents/<agentId>/sessions/<file>.jsonl.
  // Resolve stateDir the way openclaw does (OPENCLAW_STATE_DIR wins, else
  // $HOME/.openclaw) so k8s (/data/state) and bare-metal both watch the right
  // tree. The index self-heals on read regardless, so this watcher is a warm-up
  // optimisation, not a correctness dependency.
  const homeDir = process.env.HOME || process.env.USERPROFILE || "";
  const stateDir = process.env.OPENCLAW_STATE_DIR?.trim() || nodePath.join(homeDir, ".openclaw");
  const agentsRoot = nodePath.join(stateDir, "agents");
  if (!fs.existsSync(agentsRoot)) return;

  try {
    const watcher = chokidar.watch(agentsRoot, {
      ignored: WATCH_IGNORED,
      ignoreInitial: true,
      persistent: true,
      awaitWriteFinish: false,
    });
    watcher.on("all", (eventType: string, changedPath: string) => {
      if (eventType === "ready" || eventType === "raw" || eventType === "error") return;
      if (!changedPath.endsWith(".jsonl")) return;
      // Only transcript files: <agentId>/sessions/<file>.jsonl
      const rel = nodePath.relative(agentsRoot, changedPath);
      if (!rel.includes(`${nodePath.sep}sessions${nodePath.sep}`) && !rel.includes("/sessions/")) return;
      // The module debounces per-session (10s), so calling on every write is fine.
      try {
        scheduleRefreshByPath(changedPath);
      } catch {
        // Best-effort; the next read self-heals the index.
      }
    });
    watcher.on("error", (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      logger?.warn?.(`[events] session transcript watcher error: ${message}`);
    });
    sessionWatcher = watcher;
    logger?.info?.(`[events] watching session transcripts: ${agentsRoot}`);
  } catch (err) {
    logger?.warn?.(
      `[events] failed to watch session transcripts: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
