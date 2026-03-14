import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { initializeDomainEventBus, registerDomainEventSink } from "./bus.js";
import { startWorkspaceWatcher, type WorkspaceWatcherStats } from "./workspace-watcher.js";
import { createDomainEventStoreSink } from "./store.js";
import { createWorkspaceSyncSink } from "./workspace-sync.js";

let initialized = false;
let watcherInstance: { stop: () => void; stats: () => WorkspaceWatcherStats } | null = null;

export function initializePluginEvents(api: OpenClawPluginApi): void {
  if (initialized) return;
  initialized = true;

  initializeDomainEventBus(api.logger);
  registerDomainEventSink(createDomainEventStoreSink());
  registerDomainEventSink(createWorkspaceSyncSink(api.logger));

  watcherInstance = startWorkspaceWatcher(api.logger);
}

export function getWorkspaceWatcherStats(): WorkspaceWatcherStats | null {
  return watcherInstance?.stats() ?? null;
}
