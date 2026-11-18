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
