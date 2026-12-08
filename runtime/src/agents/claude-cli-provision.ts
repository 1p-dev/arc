import fs from "node:fs";
import path from "node:path";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { loadJsonFile, saveJsonFileAtomic } from "../infra/json-file.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveProviderCliProjectionWithPlugin } from "../plugins/provider-runtime.js";
import { resolveCliProjectionHarnessesFromManifests } from "../plugins/providers.js";
import type { CliProjectionFileContext } from "../plugins/types.js";
import { resolveUserPath } from "../utils.js";
import { resolveOAuthCredential } from "../vault/oauth-credentials.js";
import { resolveAuthProfileOrder } from "./auth-profiles/order.js";
import { onlyWhenPickedMessage, partitionRoutableProfiles } from "./auth-profiles/routability.js";
import { loadAuthProfileStoreForRuntime } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { clearCliCredentialCaches, type ClaudeCliProvisionResult, type CliProvisionResult } from "./cli-credentials.js";
import { pinnedCliLogin, recordProjectedCliLogin } from "./cli-login-state.js";
import { findNormalizedProviderValue, normalizeProviderId } from "./provider-id.js";

const log = createSubsystemLogger("agents/auth-profiles");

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

function isPathWithin(candidate: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== "..");
}

function isStrictlyInside(candidate: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== "..";
}

function validateHarnessHomeName(homeName: string): string {
  const trimmed = homeName.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("/") || trimmed.includes("\\")) {
    throw new Error(`Invalid CLI projection homeName: ${JSON.stringify(homeName)}`);
  }
  return trimmed;
}

type ScopedCliProjectionFileContext = CliProjectionFileContext & {
  getLastWriteError: () => string | undefined;
};

/**
 * Symlink-safe, harness-home-confined filesystem helpers injected into `ProviderCliProjection` hooks.
 * Resolves through any top-level `~/<homeName> -> <stateDir>/<stateName>` durability symlink so writes
 * always land atomically inside the harness's own home with `0600` file / `0700` dir modes and can
 * never read or write outside that harness home.
 */
export function createCliProjectionFileContext(
  homeDir?: string,
  options?: { homeName?: string },
): ScopedCliProjectionFileContext {
  const baseDir = path.resolve(homeDir ?? resolveUserPath("~"));
  const homeName = options?.homeName ? validateHarnessHomeName(options.homeName) : undefined;
  const expectedHomeDir = homeName ? path.resolve(baseDir, homeName) : baseDir;
  let lastWriteError: string | undefined;

  const resolveAllowedRoot = (createIfMissing: boolean): string => {
    if (createIfMissing) {
      fs.mkdirSync(expectedHomeDir, { recursive: true, mode: 0o700 });
    }
    try {
      return fs.realpathSync(expectedHomeDir);
    } catch {
      return expectedHomeDir;
    }
  };

  const assertRelativePathInHome = (relativePath: string): string => {
    if (path.isAbsolute(relativePath)) {
      throw new Error(`CLI projection path must be relative to home: ${relativePath}`);
    }
    const candidate = path.resolve(baseDir, relativePath);
    if (!isStrictlyInside(candidate, expectedHomeDir)) {
      throw new Error(`CLI projection path escapes harness home (${homeName ?? "~"}): ${relativePath}`);
    }
    return candidate;
  };

  const assertFilePathInAllowedRoot = (filePath: string, createRoot: boolean): string => {
    const resolved = path.resolve(filePath);
    const allowedRoot = resolveAllowedRoot(createRoot);
    const inExpected = isStrictlyInside(resolved, expectedHomeDir);
    const inRealRoot = isStrictlyInside(resolved, allowedRoot);
    if (!inExpected && !inRealRoot) {
      throw new Error(`CLI projection file escapes harness home (${homeName ?? "~"}): ${filePath}`);
    }
    const parent = path.dirname(resolved);
    if (fs.existsSync(parent)) {
      const realParent = fs.realpathSync(parent);
      if (!isPathWithin(realParent, allowedRoot)) {
        throw new Error(`CLI projection parent escapes harness home (${homeName ?? "~"}): ${filePath}`);
      }
      if (fs.existsSync(resolved)) {
        const stat = fs.lstatSync(resolved);
        if (stat.isSymbolicLink()) {
          const realTarget = fs.realpathSync(resolved);
          if (!isStrictlyInside(realTarget, allowedRoot)) {
            throw new Error(`CLI projection symlink escapes harness home (${homeName ?? "~"}): ${filePath}`);
          }
        }
      }
      return path.join(realParent, path.basename(resolved));
    }
    return resolved;
  };

  const resolvePath = (relativePath: string) => assertRelativePathInHome(relativePath);
  const resolveRealPath = (relativePath: string) => {
    const credPath = assertRelativePathInHome(relativePath);
    const allowedRoot = resolveAllowedRoot(true);
    const dir = path.dirname(credPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let realDir = dir;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      // dir was just created or is unreadable; fall back to the literal path
    }
    if (!isPathWithin(realDir, allowedRoot)) {
      throw new Error(`CLI projection directory escapes harness home (${homeName ?? "~"}): ${relativePath}`);
    }
    return path.join(realDir, path.basename(credPath));
  };

  return {
    ...(homeDir !== undefined ? { homeDir } : {}),
    resolvePath,
    resolveRealPath,
    readJson: (filePath) => {
      const safePath = assertFilePathInAllowedRoot(filePath, false);
      return loadJsonFile(safePath);
    },
    writeJsonAtomic: (filePath, data) => {
      try {
        const safePath = assertFilePathInAllowedRoot(filePath, true);
        saveJsonFileAtomic(safePath, data);
        try {
          fs.chmodSync(path.dirname(safePath), 0o700);
        } catch {
          // best-effort dir hardening
        }
      } catch (error) {
        lastWriteError = error instanceof Error ? error.message : String(error);
        throw error;
      }
    },
    getLastWriteError: () => lastWriteError,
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
  try {
    return resolved.projection.hasCredentialFile(
      createCliProjectionFileContext(options?.homeDir, { homeName: resolved.projection.homeName }),
    );
  } catch {
    return false;
  }
}

/**
 * The sign-in a CLI harness's login is projected from, or the refusal that keeps it from one: a sign-in that is only
 * when picked for chat is never the fallback of another account of the provider placed for chat, whether the harness
 * could carry that account or not (T-1207, the Plan Owner 13:07). The operator picks the sign-in for the harness, or
 * places it.
 */
export function chooseActiveCliProfile(params: {
  harness: CliHarness;
  provider: string;
  cfg?: PlayerOneConfig;
  store: AuthProfileStore;
}): { profileId?: string; refusal?: string } {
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
  const partition = partitionRoutableProfiles({ store: params.store, provider, kind: "chat", order: signIns });
  if (partition.onlyWhenPicked) {
    return { refusal: onlyWhenPickedMessage(params.store, partition.onlyWhenPicked) };
  }
  return partition.routable[0] ? { profileId: partition.routable[0] } : {};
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
    const safeHomeName = validateHarnessHomeName(homeName);
    const safeStateName = validateHarnessHomeName(stateName);
    const home = homeDir ?? resolveUserPath("~");
    const stateRoot = resolveStateDir(process.env, () => home);
    // Bare-metal: state lives under home (~/.1p) -> home is durable, no symlink.
    if (isPathWithin(stateRoot, home)) {
      return;
    }
    const durableDir = path.join(stateRoot, safeStateName);
    const homeLink = path.join(home, safeHomeName);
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
  let refusal: string | undefined;
  const resolveDefault = () => {
    const choice = chooseActiveCliProfile({ harness, provider, cfg: options?.cfg, store });
    refusal = choice.refusal;
    return choice.profileId;
  };
  const profileId = projection.selectProfile
    ? projection.selectProfile({ provider, harness, store, resolveDefault })
    : resolveDefault();
  if (!profileId) {
    if (refusal) {
      // Refused by the operator's own settings, said in plain words; the login already projected is left as it is.
      log.warn(`not provisioning ${harness} cli credentials: ${refusal}`);
      return { provisioned: false, reason: "only_when_picked", message: refusal };
    }
    return { provisioned: false, reason: "no_oauth_profile" };
  }
  // Core enforces credential type and provider ownership regardless of what a hook's
  // `selectProfile` returned, so no extension can read another provider's OAuth secret.
  const storedEntry = store.profiles[profileId];
  if (
    !storedEntry ||
    storedEntry.type !== "oauth" ||
    normalizeProviderId(storedEntry.provider) !== normalizeProviderId(provider)
  ) {
    return { provisioned: false, reason: "no_oauth_profile" };
  }
  if (options?.onlyIfProfileId && options.onlyIfProfileId !== profileId) {
    return { provisioned: false, reason: "profile_not_selected" };
  }
  let cred: Awaited<ReturnType<typeof resolveOAuthCredential>>;
  try {
    cred = await resolveOAuthCredential({ profileId, credential: storedEntry }); // secret-scan-ok
  } catch {
    return { provisioned: false, reason: "vault_unavailable" };
  }
  ensureDurableCliHome(projection.homeName, projection.stateName, options?.homeDir);

  const normalizedHarness = harness.trim().toLowerCase();
  let fileCtx: ScopedCliProjectionFileContext;
  try {
    fileCtx = createCliProjectionFileContext(options?.homeDir, { homeName: projection.homeName });
  } catch (error) {
    log.warn(`failed to provision ${normalizedHarness} cli credentials`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return { provisioned: false, reason: "write_failed" };
  }
  let result: CliProvisionResult;
  try {
    result = projection.projectCredential({
      ...fileCtx,
      credential: cred, // secret-scan-ok: runtime OAuth credential
    });
  } catch (error) {
    log.warn(`failed to provision ${normalizedHarness} cli credentials`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return { provisioned: false, reason: "write_failed" };
  }
  if (!result.provisioned) {
    if (result.reason === "legacy_scope") {
      log.warn(
        `refusing to provision ${normalizedHarness} cli credentials with legacy scope`,
        result.scopeSource ? { scopeSource: result.scopeSource } : undefined,
      );
    } else if (result.reason === "write_failed") {
      log.warn(`failed to provision ${normalizedHarness} cli credentials`, {
        error: fileCtx.getLastWriteError() ?? "write_failed",
      });
    }
    return result;
  }
  // Invalidate cached external-CLI reads so stale pre-projection tokens can never
  // be synced back over the freshly projected canonical credential.
  clearCliCredentialCaches();
  recordProjectedCliLogin(harness, profileId);
  if (result.scopeSource) {
    log.info(`provisioned ${normalizedHarness} cli credentials`, {
      path: result.path,
      scopeSource: result.scopeSource,
      expires: new Date(cred.expires).toISOString(),
    });
  } else {
    log.info(`provisioned ${normalizedHarness} cli credentials`, {
      path: result.path,
    });
  }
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
