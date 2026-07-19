import {
  getVaultInstallationProfile,
  type VaultInstallationProfile,
} from "../vault/installation-profile.js";
import { isPlatformCredentialEnvironmentKey } from "../vault/platform-credential-env.js";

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
  "EASY_TOOLS",
  "TOOLBOX_DIR",
  "COREPACK_HOME",
  "PNPM_HOME",
  "NPM_CONFIG_PREFIX",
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

export type AgentRuntimePrincipalEnv = {
  username: string;
  homeDir: string;
  shell: string;
};

function isAllowedEnvironmentKey(key: string, platform: NodeJS.Platform): boolean {
  const normalized = key.toUpperCase();
  if (COMMON_ALLOWED_ENV_KEYS.has(normalized)) {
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
  const profile =
    params.installationProfile ?? getVaultInstallationProfile({ env: process.env }).profile;
  const result: Record<string, string> = {};
  const seenWindowsKeys = new Set<string>();

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (
      typeof value !== "string" ||
      isPlatformCredentialEnvironmentKey(key) ||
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

/** Pin identity-bearing variables after all untrusted overrides are handled. */
export function applyAgentRuntimePrincipalEnv(
  env: Record<string, string>,
  principal: AgentRuntimePrincipalEnv,
): Record<string, string> {
  return {
    ...env,
    HOME: principal.homeDir,
    USER: principal.username,
    LOGNAME: principal.username,
    SHELL: principal.shell,
  };
}
