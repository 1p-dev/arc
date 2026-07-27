import { resolveCredentialLayout } from "../config/credential-paths.js";
import { resolveStateDir } from "../config/paths.js";
import { isPathInside } from "../security/scan-paths.js";
import {
  getVaultInstallationProfile,
  type VaultInstallationProfile,
} from "../vault/installation-profile.js";

export function resolveLegacyCredentialRoot(
  params: {
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
  } = {},
): string {
  return resolveCredentialLayout({
    env: params.env,
    legacyHomeDir: params.homeDir,
  }).legacyHomeCredentialsDir;
}

export function allowsLegacyCredentialGroupRead(params: {
  targetPath: string;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  homeDir?: string;
  profile?: VaultInstallationProfile;
}): boolean {
  const env = params.env ?? process.env;
  const stateDir = params.stateDir ?? resolveStateDir(env);
  const profile = params.profile ?? getVaultInstallationProfile({ env, stateDir }).profile;
  if (profile !== "legacy-compatible") {
    return false;
  }

  // Existing managed installs can have two distinct credential roots. The
  // gateway state tree uses <state>/credentials, while user-prompt and channel
  // credentials retain their canonical ~/.openclaw/credentials paths. The
  // runtime-principal helper grants its named, read-only ACL on the latter.
  const roots = resolveCredentialLayout({
    env,
    stateDir,
    legacyHomeDir: params.homeDir,
  }).allCredentialDirs;
  return roots.some((root) => isPathInside(root, params.targetPath));
}
