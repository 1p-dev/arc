import os from "node:os";
import path from "node:path";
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
  const env = params.env ?? process.env;
  const homeDir = params.homeDir ?? env.HOME?.trim() ?? os.homedir();
  return path.join(homeDir, ".openclaw", "credentials");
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
  const roots = [
    path.join(stateDir, "credentials"),
    resolveLegacyCredentialRoot({ env, homeDir: params.homeDir }),
  ];
  return roots.some((root) => isPathInside(root, params.targetPath));
}
