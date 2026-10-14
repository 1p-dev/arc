import type { PlayerOneConfig } from "../config/config.js";
import { loadConfig, resolveConfigPath, resolveCredentialLayout, resolveStateDir } from "../config/config.js";
import { buildCleanupPlan } from "./cleanup-utils.js";

export function resolveCleanupPlanFromDisk(): {
  cfg: PlayerOneConfig;
  stateDir: string;
  configPath: string;
  oauthDir: string;
  credentialDirs: string[];
  configInsideState: boolean;
  oauthInsideState: boolean;
  workspaceDirs: string[];
} {
  const cfg = loadConfig();
  const stateDir = resolveStateDir();
  const configPath = resolveConfigPath();
  const credentialLayout = resolveCredentialLayout({ stateDir });
  const oauthDir = credentialLayout.oauthDir;
  const plan = buildCleanupPlan({ cfg, stateDir, configPath, oauthDir });
  return {
    cfg,
    stateDir,
    configPath,
    oauthDir,
    credentialDirs: credentialLayout.allCredentialDirs,
    ...plan,
  };
}
