import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { isPathInside } from "../security/scan-paths.js";
import {
  getVaultInstallationProfile,
  type VaultInstallationProfile,
} from "../vault/installation-profile.js";

export function allowsLegacyCredentialGroupRead(params: {
  targetPath: string;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  profile?: VaultInstallationProfile;
}): boolean {
  const env = params.env ?? process.env;
  const stateDir = params.stateDir ?? resolveStateDir(env);
  const profile = params.profile ?? getVaultInstallationProfile({ env, stateDir }).profile;
  if (profile !== "legacy-compatible") {
    return false;
  }

  return isPathInside(path.join(stateDir, "credentials"), params.targetPath);
}
