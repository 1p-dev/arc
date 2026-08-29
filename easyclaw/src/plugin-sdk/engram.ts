export { createEngramStatusTool } from "../engram/status-tool.js";
export type { PluginRuntimeEngram as EngramPluginRuntime } from "../plugins/runtime/types.js";
import type {
  EngramMemoryCoordinatorState,
  EngramMemoryDeletion,
  EngramMemorySettings,
  EngramMemorySettingsPatch,
  EngramSleepTriggerInput,
  EngramSleepTriggerResult,
} from "../engram/types.js";

export type {
  EngramMemoryCoordinatorState,
  EngramMemoryDeletion,
  EngramMemorySettings,
  EngramMemorySettingsPatch,
  EngramSleepTriggerInput,
  EngramSleepTriggerResult,
};

/**
 * The coordinator compatibility bridge (chunk 08, series 08u). The plugin's
 * boot binds the client through `createEngramCoordinatorClientService`; the
 * readers are called from Memory Space tools and RPCs on both sides of the
 * seam. The binding is held on a process singleton, so the loader's second
 * graph sees the same current client rather than an unbound copy.
 *
 * Leaves with `boot/init.ts` (chunk 23), `agent-delete-core.ts` (chunk 13) and
 * `rpc/memory-systems.ts`.
 */
export {
  configureEngramCoordinatorClient,
  createEngramCoordinatorClientService,
  deleteCoordinatedMemory,
  readCoordinatedMemorySettings,
  readCoordinatedMemoryState,
  readCoordinatedMemoryStates,
  triggerCoordinatedSleep,
  writeCoordinatedMemorySettings,
  type CoordinatedMemoryState,
} from "../engram/coordinator-bridge.js";
