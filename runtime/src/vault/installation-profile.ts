import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveStateDir } from "../config/paths.js";

export const VAULT_INSTALLATION_PROFILE_FILENAME = "vault-installation.json";
export const VAULT_INSTALLATION_PROFILE_ENV = "PLAYER_ONE_VAULT_INSTALLATION_PROFILE";

export type VaultInstallationProfile = "legacy-compatible" | "vault-native";
export type VaultInstallationProfileSource =
  | "gateway-empty-state"
  | "legacy-default"
  | "managed-existing-state"
  | "managed-first-boot"
  | "operator-env";

export type VaultInstallationProfileRecord = {
  version: 1;
  profile: VaultInstallationProfile;
  source: VaultInstallationProfileSource;
};

export type VaultInstallationProfileState = VaultInstallationProfileRecord & {
  path: string;
  persisted: boolean;
  valid: boolean;
};

export type VaultInstallationProfileOptions = {
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  homeDir?: string;
};

const PROFILE_VALUES = new Set<VaultInstallationProfile>(["legacy-compatible", "vault-native"]);
const PROFILE_SOURCES = new Set<VaultInstallationProfileSource>([
  "gateway-empty-state",
  "legacy-default",
  "managed-existing-state",
  "managed-first-boot",
  "operator-env",
]);

let cached: VaultInstallationProfileState | undefined;

function profilePath(options: VaultInstallationProfileOptions): string {
  const env = options.env ?? process.env;
  return path.join(options.stateDir ?? resolveStateDir(env), VAULT_INSTALLATION_PROFILE_FILENAME);
}

function parseProfile(value: unknown): VaultInstallationProfileRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.version !== 1 ||
    !PROFILE_VALUES.has(record.profile as VaultInstallationProfile) ||
    !PROFILE_SOURCES.has(record.source as VaultInstallationProfileSource)
  ) {
    return undefined;
  }
  return {
    version: 1,
    profile: record.profile as VaultInstallationProfile,
    source: record.source as VaultInstallationProfileSource,
  };
}

function readPersistedProfile(filePath: string): VaultInstallationProfileState | undefined {
  if (cached?.path === filePath) {
    return cached;
  }
  try {
    const parsed = parseProfile(JSON.parse(fs.readFileSync(filePath, "utf8")));
    if (!parsed) {
      return undefined;
    }
    cached = { ...parsed, path: filePath, persisted: true, valid: true };
    return cached;
  } catch {
    return undefined;
  }
}

function fallbackState(filePath: string, valid: boolean): VaultInstallationProfileState {
  return {
    version: 1,
    profile: "legacy-compatible",
    source: "legacy-default",
    path: filePath,
    persisted: false,
    valid,
  };
}

function explicitProfile(env: NodeJS.ProcessEnv): VaultInstallationProfile | undefined {
  const value = env[VAULT_INSTALLATION_PROFILE_ENV]?.trim();
  return PROFILE_VALUES.has(value as VaultInstallationProfile) ? (value as VaultInstallationProfile) : undefined;
}

function directoryIsEmpty(directory: string): boolean {
  try {
    return fs.readdirSync(directory).length === 0;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function isDemonstrablyEmpty(options: VaultInstallationProfileOptions): boolean {
  const env = options.env ?? process.env;
  const stateDir = options.stateDir ?? resolveStateDir(env);
  if (!directoryIsEmpty(stateDir)) {
    return false;
  }

  const homeDir = options.homeDir ?? env.HOME?.trim() ?? os.homedir();
  const homeStateDir = path.join(homeDir, ".1p");
  return path.resolve(homeStateDir) === path.resolve(stateDir) || directoryIsEmpty(homeStateDir);
}

function persistProfile(filePath: string, record: VaultInstallationProfileRecord): VaultInstallationProfileState {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  const persisted = readPersistedProfile(filePath);
  return persisted ?? fallbackState(filePath, false);
}

/** Read the immutable installation profile. Missing or invalid state fails open to legacy. */
export function getVaultInstallationProfile(
  options: VaultInstallationProfileOptions = {},
): VaultInstallationProfileState {
  const filePath = profilePath(options);
  const persisted = readPersistedProfile(filePath);
  if (persisted) {
    return persisted;
  }

  const exists = fs.existsSync(filePath);
  if (!exists) {
    const selected = explicitProfile(options.env ?? process.env);
    if (selected) {
      return {
        version: 1,
        profile: selected,
        source: "operator-env",
        path: filePath,
        persisted: false,
        valid: true,
      };
    }
  }
  return fallbackState(filePath, !exists);
}

/**
 * Persist the profile before vault migration or user-state creation. A marker is
 * never replaced. Only completely empty state can auto-select vault-native.
 */
export function initializeVaultInstallationProfile(
  options: VaultInstallationProfileOptions = {},
): VaultInstallationProfileState {
  const current = getVaultInstallationProfile(options);
  if (current.persisted || !current.valid) {
    return current;
  }

  const env = options.env ?? process.env;
  const selected = explicitProfile(env);
  const record: VaultInstallationProfileRecord = selected
    ? { version: 1, profile: selected, source: "operator-env" }
    : isDemonstrablyEmpty(options)
      ? { version: 1, profile: "vault-native", source: "gateway-empty-state" }
      : { version: 1, profile: "legacy-compatible", source: "legacy-default" };
  return persistProfile(current.path, record);
}

export function isVaultNativeInstallation(options: VaultInstallationProfileOptions = {}): boolean {
  return getVaultInstallationProfile(options).profile === "vault-native";
}

export function resetVaultInstallationProfileCacheForTests(): void {
  cached = undefined;
}
