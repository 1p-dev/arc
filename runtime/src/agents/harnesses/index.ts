/**
 * The coding harnesses' behaviour: one file per harness (`claude.ts`, `codex.ts`, ...), each acting on the facts in its
 * definition (`canon/harnesses/`). Extensions reach it through the plugin SDK (`plugin-sdk/acp-runtime`).
 */
export { harnessBehaviour } from "./behaviour.js";
export type { EndpointSettingsHome, EndpointSettingsInput, HarnessBehaviour } from "./types.js";
export {
  harnessEndpointArcModelName,
  harnessEndpointModelValue,
  harnessEndpointSpawn,
  harnessOwnLoginPreparation,
  harnessRoutesThroughEndpoint,
  type HarnessEndpointSpawn,
} from "./endpoint.js";
