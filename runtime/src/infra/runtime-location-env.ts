import { HARNESS_IDS, HARNESSES } from "../canon/harnesses/index.js";
import { REQUIRED_EXTENSIONS_ENV } from "../plugins/operator-extensions/env.js";
import { normalizeEnvVarKey } from "./host-env-security.js";

/**
 * Names only the host may set: where the runtime finds its own state, config
 * and credentials, the code it loads and the programs it runs, and where and
 * whether it writes temp files and debug captures. The runtime reads them from
 * process.env when it uses them, so a value put there after boot moves the
 * gateway onto a file or a program of the writer's choosing; a program path is
 * code execution as the gateway's user, and a capture written where an agent
 * can read it hands over whole request payloads. A config write (config/config-env-vars.ts) and a skill's
 * env (agents/skills/env-overrides.ts) both reach the gateway's own
 * process.env, and an agent can make either, so neither may set these: only
 * the host does, in its own environment (#14 security review).
 *
 * Two parts. The rule: in the runtime's own namespaces, a name that ends in a
 * path suffix is a path (PLAYER_ONE_SOFFICE_PATH, PLAYER_ONE_STATE_DIR,
 * PLAYER_ONE_VAULT_KEY_FILE, FLOWDOWN_CLI_PATH, WORKSPACE_SYNC_RCLONE_BIN), so
 * a name added later is covered without an edit here. The list: the names the
 * rule cannot see, found by auditing what the runtime and its extensions pass
 * to spawn, execFile or exec, load as code, or keep credentials under.
 *
 * isOutboundTrustEnvVarName (infra/host-env-security.ts) is the same rule for
 * the names that move or untrust the gateway's outbound requests.
 */
const RUNTIME_NAMESPACES = ["PLAYER_ONE_", "FLOWDOWN_", "WORKSPACE_SYNC_", "EASY_", "OPENCLAW_"] as const;

const PATH_SUFFIXES = [
  "_PATH",
  "_PATHS",
  "_DIR",
  "_DIRS",
  "_FILE",
  "_ROOT",
  "_HOME",
  "_BIN",
  "_BINARY",
  "_COMMAND",
  "_CMD",
  "_EXECUTABLE",
  "_SCRIPT",
  "_IMAGE",
  "_PYTHON",
  "_NODE",
  "_MODULE",
  "_MODULES",
  "_INTERPRETER",
  "_RUNNER",
  "_LAUNCHER",
  "_WRAPPER",
  "_HELPER",
  "_PROGRAM",
  "_PREFS",
  "_CLI",
] as const;

const HOST_ONLY_ENV_KEYS: ReadonlySet<string> = new Set([
  // The runtime's own names outside the rule: the profile picks the state dir,
  // workspace dir and service names; the shell is the program exec runs; the
  // debug captures write whole request payloads and model streams to disk.
  "PLAYER_ONE_PROFILE",
  "PLAYER_ONE_SHELL",
  // Also matched by the rule; named so the guarantee does not rest on it.
  "PLAYER_ONE_PINNED_WRITE_PYTHON",
  "PLAYER_ONE_BROWSER_CONTROL_MODULE",
  // What an update installs, and the switch that runs the login shell.
  "PLAYER_ONE_UPDATE_PACKAGE_SPEC",
  "PLAYER_ONE_LOAD_SHELL_ENV",
  "PLAYER_ONE_ANTHROPIC_PAYLOAD_LOG",
  "PLAYER_ONE_RAW_STREAM",
  "PLAYER_ONE_CACHE_TRACE",
  // Which operator extensions the gateway must load (plugins/operator-extensions).
  REQUIRED_EXTENSIONS_ENV,
  // Kept to the host.
  "PLAYER_ONE_SOFTWARE_ACCESS",
  // The home the config home hangs off, and its fallbacks.
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  // Older or foreign spellings of runtime locations.
  "PI_CODING_AGENT_DIR",
  "AGENCY_BUNDLED_TEMPLATES_DIR",
  "WORKSPACE_BASE_PATH",
  // Temp and XDG roots.
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_BIN_HOME",
  // Programs and the trees they are found in.
  "BROWSER_EXECUTABLE_PATH",
  "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH",
  "PLAYWRIGHT_BROWSERS_PATH",
  "HOMEBREW_PREFIX",
  "HOMEBREW_BREW_FILE",
  "MISE_DATA_DIR",
  "NVM_DIR",
  "FNM_DIR",
  "VOLTA_HOME",
  "ASDF_DATA_DIR",
  "PNPM_HOME",
  "BUN_INSTALL",
  "CLOUDSDK_PYTHON",
  // Where a CLI the runtime drives keeps its credentials and config. A coding
  // harness's home (CODEX_HOME, CLAUDE_CONFIG_DIR, KIMI_CODE_HOME, ...) or its
  // inline settings (OPENCODE_CONFIG_CONTENT) name the hooks and MCP servers it
  // runs, so each harness's settings variables are the host's (`canon/harnesses/`).
  ...HARNESS_IDS.flatMap((id) => [HARNESSES[id].settings.homeEnv, HARNESSES[id].settings.contentEnv]).filter(
    (name): name is string => name !== undefined,
  ),
  "GOOGLE_WORKSPACE_CLI_CONFIG_DIR",
  "RCLONE_CONFIG",
  "CLAWHUB_CONFIG_PATH",
  "CLAWDHUB_CONFIG_PATH",
]);

/** True for a name only the host may set, in any case. */
export function isRuntimeLocationEnvVarName(rawKey: string): boolean {
  const key = normalizeEnvVarKey(rawKey);
  if (key === null) {
    return false;
  }
  const upper = key.toUpperCase();
  if (HOST_ONLY_ENV_KEYS.has(upper)) {
    return true;
  }
  return (
    RUNTIME_NAMESPACES.some((namespace) => upper.startsWith(namespace)) &&
    PATH_SUFFIXES.some((suffix) => upper.endsWith(suffix))
  );
}
