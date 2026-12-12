import { getVaultInstallationProfile, type VaultInstallationProfile } from "../vault/installation-profile.js";
import { isCredentialEnvironmentKey } from "../vault/platform-credential-env.js";

const COMMON_ALLOWED_ENV_KEYS = new Set([
  "PATH",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "CLICOLOR",
  "CLICOLOR_FORCE",
]);

const POSIX_ALLOWED_ENV_KEYS = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  // User session bus locators (T-1211): needed for `systemd-run --user` /
  // `systemctl --user` under `vault-native` and `player-one-vault` commands.
  // Both are non-secret paths/addresses for the gateway's own uid-scoped
  // runtime directory and peer-authenticated user bus.
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "PLAYER_ONE_TOOLS",
  "TOOLBOX_DIR",
  "COREPACK_HOME",
  "PNPM_HOME",
  "NPM_CONFIG_PREFIX",
  // Shared caches under the persistent tool tree (#396). Without these a
  // child rebuilds a private ~/.npm and ~/.cache/pip in a location the disk
  // safeguard cannot size.
  "NPM_CONFIG_CACHE",
  "PIP_CACHE_DIR",
  "PYTHONPATH",
  "PYTHONUSERBASE",
  "PIP_TARGET",
  "PIPX_HOME",
  "PIPX_BIN_DIR",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOBIN",
  "UV_CACHE_DIR",
  "UV_TOOL_DIR",
  "UV_TOOL_BIN_DIR",
  "UV_PYTHON_INSTALL_DIR",
  "YARN_GLOBAL_FOLDER",
  "YARN_CACHE_FOLDER",
  // Telemetry opt-outs baked as image ENV (root Dockerfile / sandbox images).
  // The scrub must pass them through, or on-demand harness CLIs (claude /
  // codex / gemini) and sandbox tools silently regain vendor phone-home.
  "DO_NOT_TRACK",
  "DISABLE_TELEMETRY",
  "DISABLE_ERROR_REPORTING",
  "HOMEBREW_NO_ANALYTICS",
]);

const WINDOWS_ALLOWED_ENV_KEYS = new Set([
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TEMP",
  "TMP",
  "PSMODULEPATH",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "PROGRAMDATA",
  "LOCALAPPDATA",
  "APPDATA",
]);

const POSIX_LOCALE_ENV_KEY =
  /^LC_(?:ALL|ADDRESS|COLLATE|CTYPE|IDENTIFICATION|MEASUREMENT|MESSAGES|MONETARY|NAME|NUMERIC|PAPER|TELEPHONE|TIME)$/u;

// Directory overrides that decide WHERE managed installs keep their data. These are
// paths, not credentials, and they must reach child processes: a CLI that inherits
// HOME but not these resolves the default ~/.1p and can initialise a second,
// empty state tree beside the real one. Under `legacy-compatible` the whole env is
// forwarded anyway, so this only changes behaviour for strict (vault-native) installs.
const PLAYER_ONE_PATH_ENV_KEYS = new Set(["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_WORKSPACE_DIR"]);

function isAllowedEnvironmentKey(key: string, platform: NodeJS.Platform): boolean {
  const normalized = key.toUpperCase();
  if (COMMON_ALLOWED_ENV_KEYS.has(normalized) || PLAYER_ONE_PATH_ENV_KEYS.has(normalized)) {
    return true;
  }
  if (platform === "win32") {
    return WINDOWS_ALLOWED_ENV_KEYS.has(normalized);
  }
  return POSIX_ALLOWED_ENV_KEYS.has(normalized) || POSIX_LOCALE_ENV_KEY.test(normalized);
}

/**
 * Copy only non-sensitive compatibility variables into an agent child.
 * Explicit request-scoped overrides are validated and merged by the host exec
 * policy after this base environment has been built.
 */
export function buildAgentRuntimeBaseEnv(params: {
  sourceEnv?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  installationProfile?: VaultInstallationProfile;
}): Record<string, string> {
  const sourceEnv = params.sourceEnv ?? process.env;
  const platform = params.platform ?? process.platform;
  const profile = params.installationProfile ?? getVaultInstallationProfile({ env: process.env }).profile;
  const result: Record<string, string> = {};
  const seenWindowsKeys = new Set<string>();

  for (const [key, value] of Object.entries(sourceEnv)) {
    // No credential reaches a child by name, on either profile: the platform's
    // own, and any variable whose name says it holds one (`*_API_KEY`,
    // `*_TOKEN`, `*_SECRET`, `*_PASSWORD` and the like). The legacy-compatible
    // profile used to pass an operator's own provider keys through; the
    // operator ended that on 2026-10-11 (local-ai #7): a credential an agent
    // may use goes through the vault's bindings, never the inherited
    // environment, and what a child prints of one is redacted on its way to
    // the transcript as well (infra/exec-output-redaction.ts).
    if (
      typeof value !== "string" ||
      isCredentialEnvironmentKey(key) ||
      (profile !== "legacy-compatible" && !isAllowedEnvironmentKey(key, platform))
    ) {
      continue;
    }
    if (platform === "win32") {
      const normalized = key.toUpperCase();
      if (seenWindowsKeys.has(normalized)) {
        continue;
      }
      seenWindowsKeys.add(normalized);
    }
    result[key] = value;
  }

  return result;
}
