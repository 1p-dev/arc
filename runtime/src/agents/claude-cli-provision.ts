import fs from "node:fs";
import path from "node:path";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { loadJsonFile, saveJsonFileAtomic } from "../infra/json-file.js";
import { resolveProviderCliProjectionWithPlugin } from "../plugins/provider-runtime.js";
import { resolveCliProjectionHarnessesFromManifests } from "../plugins/providers.js";
import type { CliProjectionFileContext } from "../plugins/types.js";
import { resolveUserPath } from "../utils.js";
import { resolveOAuthCredential } from "../vault/oauth-credentials.js";
import { resolveAuthProfileOrder } from "./auth-profiles/order.js";
import { partitionRoutableProfiles } from "./auth-profiles/routability.js";
import { loadAuthProfileStoreForRuntime } from "./auth-profiles/store.js";
import type { AuthProfileStore, OAuthCredential } from "./auth-profiles/types.js";
import {
  clearCliCredentialCaches,
  type ClaudeCliProvisionResult,
  type CliProvisionResult,
} from "./cli-credentials.js";
import { pinnedCliLogin, recordProjectedCliLogin } from "./cli-login-state.js";
import { findNormalizedProviderValue } from "./provider-id.js";

/**
 * A coding-harness CLI whose login we bridge from the canonical OAuth store.
 * Widened to `string` so any extension can register a `ProviderPlugin.cliProjection` hook.
 */
export type CliHarness = string;

/** Return the harness routing id when an installed provider extension declares CLI projection for it. */
export function resolveCanonicalCliHarness(
  value: string | undefined,
  options?: { cfg?: PlayerOneConfig; workspaceDir?: string; env?: NodeJS.ProcessEnv },
): CliHarness | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  const declared = resolveCliProjectionHarnessesFromManifests({
    config: options?.cfg,
    workspaceDir: options?.workspaceDir,
    env: options?.env,
  });
  if (declared.includes(normalized)) {
    return normalized;
  }
  return resolveProviderCliProjectionWithPlugin({
    harness: normalized,
    config: options?.cfg,
    workspaceDir: options?.workspaceDir,
    env: options?.env,
  })
    ? normalized
    : undefined;
}

/**
 * Symlink-safe filesystem helpers injected into `ProviderCliProjection` hooks.
 * Resolves through any `~/<dir> -> <stateDir>/<dir>` durability symlink so writes
 * always land atomically on the canonical target with `0600` file / `0700` dir modes.
 */
export function createCliProjectionFileContext(
  homeDir?: string,
  options?: { homeName?: string; homeEnv?: string; env?: NodeJS.ProcessEnv },
): CliProjectionFileContext {
  const baseDir = homeDir ?? resolveUserPath("~");
  const envHomeDir =
    !homeDir && options?.homeEnv ? (options.env ?? process.env)[options.homeEnv]?.trim() : undefined;
  const resolvedEnvHomeDir = envHomeDir ? resolveUserPath(envHomeDir) : undefined;
  const homePrefix = options?.homeName ? `${options.homeName}/` : undefined;
  const resolvePath = (relativePath: string) => {
    if (resolvedEnvHomeDir && homePrefix && relativePath.startsWith(homePrefix)) {
      return path.join(resolvedEnvHomeDir, relativePath.slice(homePrefix.length));
    }
    return path.join(baseDir, relativePath);
  };
  const resolveRealPath = (relativePath: string) => {
    const credPath = resolvePath(relativePath);
    const dir = path.dirname(credPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let realDir = dir;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      // dir was just created or is unreadable; fall back to the literal path
    }
    return path.join(realDir, path.basename(credPath));
  };
  return {
    ...(homeDir !== undefined ? { homeDir } : {}),
    resolvePath,
    resolveRealPath,
    readJson: (filePath) => loadJsonFile(filePath),
    writeJsonAtomic: (filePath, data) => {
      saveJsonFileAtomic(filePath, data);
      try {
        fs.chmodSync(path.dirname(filePath), 0o700);
      } catch {
        // best-effort dir hardening
      }
    },
  };
}

/**
 * Whether the runtime user's native CLI credential file is structurally usable.
 * Checks the file directly (no platform keychain prompt) via the harness's extension hook.
 */
export function hasCanonicalCliCredentialFile(
  harness: CliHarness,
  options?: { cfg?: PlayerOneConfig; homeDir?: string; workspaceDir?: string; env?: NodeJS.ProcessEnv },
): boolean {
  const resolved = resolveProviderCliProjectionWithPlugin({
    harness,
    config: options?.cfg,
    workspaceDir: options?.workspaceDir,
    env: options?.env,
  });
  if (!resolved) {
    return false;
  }
  return resolved.projection.hasCredentialFile(
    createCliProjectionFileContext(options?.homeDir, {
      homeName: resolved.projection.homeName,
      homeEnv: resolved.projection.homeEnv,
      env: options?.env,
    }),
  );
}

function isPathWithin(candidate: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== "..");
}

function resolveActiveCliProfile(params: {
  harness: CliHarness;
  provider: string;
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
}): string | undefined {
  const { provider } = params;
  // An account a usage-limit failover moved the login to outranks the last
  // good one while it is usable, so the login does not switch back mid-run
  // (`cli-login-state.ts`). A resting preference is skipped by the order,
  // and the pin then follows the account projected instead.
  const currentProfile = pinnedCliLogin(params.harness) ?? findNormalizedProviderValue(params.store.lastGood, provider);
  const signIns = resolveAuthProfileOrder({
    cfg: params.cfg,
    store: params.store,
    provider,
    preferredProfile: currentProfile,
  }).filter((id) => params.store.profiles[id]?.type === "oauth");
  // The sign-in is picked by itself, for a coding chat: one the rule lets
  // serve chat by itself comes first (canon/account-routability.ts). The
  // operator chose the harness, so with every sign-in kept out the order
  // stands whole and the harness still runs.
  return partitionRoutableProfiles({ store: params.store, provider, kind: "chat", order: signIns }).routable[0];
}

/**
 * Ensure a harness's credential home is DURABLE. On k8s tenants the pod home is
 * ephemeral (state lives on a separate /data PVC), so make `~/<homeName>` a symlink
 * to `<stateDir>/<stateName>` -- a written login then survives pod rolls. On
 * bare-metal (state under home) the home is already durable, so this is a no-op.
 * Boot owns migration of a pre-existing real directory. This projection path
 * only creates a link when the HOME location is absent, so a failed or partial
 * copy can never lead to deleting a user's CLI login. Best-effort: never throws;
 * provisioning falls back to whichever HOME location already exists.
 */
function ensureDurableCliHome(homeName: string, stateName: string, homeDir?: string): void {
  try {
    const home = homeDir ?? resolveUserPath("~");
    const stateRoot = resolveStateDir(process.env, () => home);
    // Bare-metal: state lives under home (~/.1p) -> home is durable, no symlink.
    if (isPathWithin(stateRoot, home)) {
      return;
    }
    const durableDir = path.join(stateRoot, stateName);
    const homeLink = path.join(home, homeName);
    fs.mkdirSync(durableDir, { recursive: true });
    try {
      fs.chmodSync(durableDir, 0o700);
    } catch {
      // best-effort hardening
    }
    let linkStat: fs.Stats | undefined;
    try {
      linkStat = fs.lstatSync(homeLink);
    } catch {
      // homeLink absent -> create the symlink below
    }
    if (linkStat?.isSymbolicLink()) {
      try {
        if (fs.realpathSync(homeLink) === fs.realpathSync(durableDir)) {
          return;
        }
        // A valid link to another location is an explicit existing layout.
        // Keep it and let the provisioner write through that link.
        return;
      } catch {
        // A broken symlink contains no reachable data and can be repaired.
      }
      fs.unlinkSync(homeLink); // a symlink: safe to unlink
    } else if (linkStat) {
      // A real file or directory may hold a login that boot has not reconciled
      // yet. Never replace it from an on-demand projection.
      return;
    }
    fs.mkdirSync(path.dirname(homeLink), { recursive: true });
    fs.symlinkSync(durableDir, homeLink);
  } catch {
    // best-effort: durability is a nice-to-have; the write still lands in the home dir
  }
}

/**
 * Project the canonical OAuth credential for a harness's provider into that harness's
 * on-disk CLI login via the provider extension's `cliProjection` hook.
 *
 * Call this on OAuth connect, on boot, and after each runtime token refresh.
 * Returns a structured result and never throws.
 */
export async function provisionCliFromCanonical(
  harness: CliHarness,
  options?: {
    cfg?: PlayerOneConfig;
    homeDir?: string;
    agentDir?: string;
    workspaceDir?: string;
    env?: NodeJS.ProcessEnv;
    store?: AuthProfileStore;
    /** Skip projection unless this is the harness's currently selected safe profile. */
    onlyIfProfileId?: string;
  },
): Promise<CliProvisionResult> {
  const resolved = resolveProviderCliProjectionWithPlugin({
    harness,
    config: options?.cfg,
    workspaceDir: options?.workspaceDir,
    env: options?.env,
  });
  if (!resolved) {
    return { provisioned: false, reason: "no_oauth_profile" };
  }
  const { provider, projection } = resolved;
  const store = options?.store ?? loadAuthProfileStoreForRuntime(options?.agentDir);
  const resolveDefault = () => resolveActiveCliProfile({ harness, provider, cfg: options?.cfg, store });
  const profileId = projection.selectProfile
    ? projection.selectProfile({ provider, harness, store, resolveDefault })
    : resolveDefault();
  if (!profileId) {
    return { provisioned: false, reason: "no_oauth_profile" };
  }
  if (options?.onlyIfProfileId && options.onlyIfProfileId !== profileId) {
    return { provisioned: false, reason: "profile_not_selected" };
  }
  const storedCredential = store.profiles[profileId] as OAuthCredential; // secret-scan-ok
  let cred: Awaited<ReturnType<typeof resolveOAuthCredential>>;
  try {
    cred = await resolveOAuthCredential({ profileId, credential: storedCredential }); // secret-scan-ok
  } catch {
    return { provisioned: false, reason: "vault_unavailable" };
  }
  ensureDurableCliHome(projection.homeName, projection.stateName, options?.homeDir);

  const fileCtx = createCliProjectionFileContext(options?.homeDir, {
    homeName: projection.homeName,
    homeEnv: projection.homeEnv,
    env: options?.env,
  });
  const result = projection.projectCredential({
    ...fileCtx,
    credential: cred,
  });
  if (!result.provisioned) {
    return result;
  }
  // Invalidate cached external-CLI reads so stale pre-projection tokens can never
  // be synced back over the freshly projected canonical credential.
  clearCliCredentialCaches();
  recordProjectedCliLogin(harness, profileId);
  return { ...result, profileId };
}

/**
 * Back-compat wrapper: project the canonical Anthropic OAuth into Claude Code's login.
 * Existing callers (onboard-auth, auth-health, docker-setup) and the plugin-sdk export
 * use this exact signature; it delegates to the generic dispatcher.
 */
export async function provisionClaudeCliFromCanonical(options?: {
  cfg?: PlayerOneConfig;
  homeDir?: string;
  agentDir?: string;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  store?: AuthProfileStore;
  onlyIfProfileId?: string;
}): Promise<ClaudeCliProvisionResult> {
  return (await provisionCliFromCanonical("claude", options)) as ClaudeCliProvisionResult;
}
