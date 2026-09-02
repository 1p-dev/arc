export type {
  CreateSandboxBackendParams,
  RemoteShellSandboxHandle,
  RunSshSandboxCommandParams,
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
  SandboxBackendExecSpec,
  SandboxBackendFactory,
  SandboxFsBridge,
  SandboxFsStat,
  SandboxBackendHandle,
  SandboxBackendId,
  SandboxBackendManager,
  SandboxBackendRegistration,
  SandboxBackendRuntimeInfo,
  SandboxContext,
  SandboxResolvedPath,
  SandboxSshConfig,
  SshSandboxSession,
  SshSandboxSettings,
} from "../agents/sandbox.js";
export type { EasyConfig } from "../config/config.js";

export {
  buildExecRemoteCommand,
  buildRemoteCommand,
  buildSshSandboxArgv,
  createRemoteShellSandboxFsBridge,
  createSshSandboxSessionFromConfigText,
  createSshSandboxSessionFromSettings,
  disposeSshSandboxSession,
  getSandboxBackendFactory,
  getSandboxBackendManager,
  registerSandboxBackend,
  requireSandboxBackendFactory,
  isToolReachableBySandboxAgent,
  runSshSandboxCommand,
  shellEscape,
  uploadDirectoryToSshTarget,
} from "../agents/sandbox.js";

export {
  runPluginCommandWithTimeout,
  type PluginCommandRunOptions,
  type PluginCommandRunResult,
} from "./run-command.js";
export { createManagedTempDir } from "../infra/managed-temp.js";
export { resolvePreferredEasyTmpDir } from "../infra/tmp-openclaw-dir.js";

// One-release aliases of the SDK-exported OpenClaw* names renamed by the
// identifier pass (operator ruling 2, 2026-09-02, PLAN §4). The measurement
// found no out-of-repo consumer; belt-and-braces only. They die at the cut
// with the openclaw/plugin-sdk specifier (R9). Marker lines are skipped by
// the rename tool's identifier mode.
export { resolvePreferredEasyTmpDir as resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js"; // EASY-ID-RENAME-ALIAS
