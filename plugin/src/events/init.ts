import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { initializeDomainEventBus, registerDomainEventSink } from "./bus.js";
import { startSearchReindexScheduler, type ReindexSchedulerStats } from "./search-reindex-scheduler.js";
import { createSearchIndexerSink } from "./search-indexer.js";
import { createDomainEventStoreSink } from "./store.js";
import { createWorkspaceSyncSink } from "./workspace-sync.js";

let initialized = false;
let schedulerInstance: { stop: () => void; stats: () => ReindexSchedulerStats } | null = null;

export function initializePluginEvents(api: OpenClawPluginApi): void {
  if (initialized) return;
  initialized = true;

  initializeDomainEventBus(api.logger);
  registerDomainEventSink(createDomainEventStoreSink());
  registerDomainEventSink(createWorkspaceSyncSink(api.logger));

  const searchSink = createSearchIndexerSink(api.logger);
  if (searchSink) {
    registerDomainEventSink(searchSink);
    schedulerInstance = startSearchReindexScheduler(api.logger);
  }
}

export function getReindexSchedulerStats(): ReindexSchedulerStats | null {
  return schedulerInstance?.stats() ?? null;
}
