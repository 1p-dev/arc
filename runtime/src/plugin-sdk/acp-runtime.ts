// Public ACP runtime helpers for plugins that integrate with ACP control/session state.

export { getAcpSessionManager } from "../acp/control-plane/manager.js";
export { AcpRuntimeError, isAcpRuntimeError } from "../acp/runtime/errors.js";
export type { AcpRuntimeErrorCode } from "../acp/runtime/errors.js";
export {
  getAcpRuntimeBackend,
  registerAcpRuntimeBackend,
  requireAcpRuntimeBackend,
  unregisterAcpRuntimeBackend,
} from "../acp/runtime/registry.js";
export type {
  AcpRuntime,
  AcpRuntimeCapabilities,
  AcpRuntimeDoctorReport,
  AcpRuntimeEnsureInput,
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimeStatus,
  AcpRuntimeTurnInput,
  AcpSessionUpdateTag,
} from "../acp/runtime/types.js";
export { readAcpSessionEntry } from "../acp/runtime/session-meta.js";
export type { AcpSessionStoreEntry } from "../acp/runtime/session-meta.js";
// Where and with what a harness session's ACP process reaches Player One's
// own MCP (`mcp-server/harness-session/credential.ts`): a backend reads it
// for the session it spawns for, and hands it to the process environment only.
export { readHarnessSessionMcpAccess } from "../mcp-server/harness-session/credential.js";
export type { HarnessSessionMcpAccess } from "../mcp-server/harness-session/credential.js";
// The variables that name a harness session's key files, written for the
// session by the gateway (`vault/harness-key-files.ts`): a backend adds them to
// the environment of the processes it spawns for the session. Paths, never values.
export { readHarnessKeyFileEnvironment } from "../vault/harness-key-file-registry.js";
// Where and with what a harness session's processes reach this installation's
// model endpoint, when the session goes through it (`seat-keys/harness-session.ts`):
// a backend reads it for the session it spawns for, and writes it into that
// harness's own settings (its environment, or its config file). Never a log.
export {
  harnessSessionGoesThroughEndpoint,
  readHarnessSessionEndpointAccess,
} from "../seat-keys/harness-session-registry.js";
export type { HarnessEndpointModels, HarnessSessionEndpointAccess } from "../seat-keys/harness-session-registry.js";
// The coding harnesses' definitions (`canon/harnesses/`) and what each does with
// them (`agents/harnesses/`): an ACP backend reads which harness a session runs,
// how to start it and how to point it at Arc's endpoint here, never from a table
// of its own.
export {
  CODEX_ACP_EFFORT_CONFIG_ID,
  CODEX_ACP_VERSION,
  HARNESS_IDS,
  HARNESSES,
  harnessAllowsVaultBinding,
  harnessDefinitionOf,
  harnessIdOf,
} from "../canon/harnesses/index.js";
export type { HarnessDefinition, HarnessId } from "../canon/harnesses/index.js";
export {
  harnessEndpointArcModelName,
  harnessEndpointModelValue,
  harnessEndpointSpawn,
  harnessOwnLoginPreparation,
  harnessRoutesThroughEndpoint,
} from "../agents/harnesses/index.js";
export type { HarnessEndpointSpawn } from "../agents/harnesses/index.js";
