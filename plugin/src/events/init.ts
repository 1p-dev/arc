import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { initializeDomainEventBus, registerDomainEventSink } from "./bus.js";
import { createSearchIndexerSink } from "./search-indexer.js";
import { createDomainEventStoreSink } from "./store.js";

let initialized = false;

export function initializePluginEvents(api: OpenClawPluginApi): void {
  if (initialized) return;
  initialized = true;

  initializeDomainEventBus(api.logger);
  registerDomainEventSink(createDomainEventStoreSink());

  const searchSink = createSearchIndexerSink(api.logger);
  if (searchSink) {
    registerDomainEventSink(searchSink);
  }
}
