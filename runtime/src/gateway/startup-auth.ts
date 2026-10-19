import crypto from "node:crypto";
import type { GatewayAuthConfig, GatewayTailscaleConfig, PlayerOneConfig } from "../config/config.js";
import type { ConfigWriteOptions } from "../config/config.js";
import { writeConfigFile } from "../config/config.js";
import { hasConfiguredSecretInput } from "../config/types.secrets.js";
import { assertExplicitGatewayAuthModeWhenBothConfigured } from "./auth-mode-policy.js";
import { resolveGatewayAuth, type ResolvedGatewayAuth } from "./auth.js";
import type { BootJobs } from "./boot-jobs.js";
import { hasGatewayPasswordEnvCandidate, hasGatewayTokenEnvCandidate, readGatewayTokenEnv } from "./credentials.js";
import { resolveRequiredConfiguredSecretRefInputString } from "./resolve-configured-secret-input-string.js";
import { type GatewayAuthPersistIntent, scheduleGatewayAuthPersistRetry } from "./startup-auth-persist.js";

export function mergeGatewayAuthConfig(base?: GatewayAuthConfig, override?: GatewayAuthConfig): GatewayAuthConfig {
  const merged: GatewayAuthConfig = { ...base };
  if (!override) {
    return merged;
  }
  if (override.mode !== undefined) {
    merged.mode = override.mode;
  }
  if (override.token !== undefined) {
    merged.token = override.token;
  }
  if (override.password !== undefined) {
    merged.password = override.password;
  }
  if (override.allowTailscale !== undefined) {
    merged.allowTailscale = override.allowTailscale;
  }
  if (override.rateLimit !== undefined) {
    merged.rateLimit = override.rateLimit;
  }
  if (override.trustedProxy !== undefined) {
    merged.trustedProxy = override.trustedProxy;
  }
  return merged;
}

export function mergeGatewayTailscaleConfig(
  base?: GatewayTailscaleConfig,
  override?: GatewayTailscaleConfig,
): GatewayTailscaleConfig {
  const merged: GatewayTailscaleConfig = { ...base };
  if (!override) {
    return merged;
  }
  if (override.mode !== undefined) {
    merged.mode = override.mode;
  }
  if (override.resetOnExit !== undefined) {
    merged.resetOnExit = override.resetOnExit;
  }
  return merged;
}

function resolveGatewayAuthFromConfig(params: {
  cfg: PlayerOneConfig;
  env: NodeJS.ProcessEnv;
  authOverride?: GatewayAuthConfig;
  tailscaleOverride?: GatewayTailscaleConfig;
}) {
  const tailscaleConfig = mergeGatewayTailscaleConfig(params.cfg.gateway?.tailscale, params.tailscaleOverride);
  return resolveGatewayAuth({
    authConfig: params.cfg.gateway?.auth,
    authOverride: params.authOverride,
    env: params.env,
    tailscaleMode: tailscaleConfig.mode ?? "off",
  });
}

function shouldPersistGeneratedToken(params: {
  persistRequested: boolean;
  resolvedAuth: ResolvedGatewayAuth;
}): boolean {
  if (!params.persistRequested) {
    return false;
  }

  // Keep CLI/runtime mode overrides ephemeral: startup should not silently
  // mutate durable auth policy when mode was chosen by an override flag.
  if (params.resolvedAuth.modeSource === "override") {
    return false;
  }

  return true;
}

function replaceUnavailableGatewayAuthRef(
  cfg: PlayerOneConfig,
  options: { disableTailscaleFunnel: boolean },
): PlayerOneConfig {
  return {
    ...cfg,
    gateway: {
      ...cfg.gateway,
      tailscale: options.disableTailscaleFunnel
        ? {
            ...cfg.gateway?.tailscale,
            mode: "off",
          }
        : cfg.gateway?.tailscale,
      auth: {
        ...cfg.gateway?.auth,
        mode: "token",
        token: undefined,
        password: undefined,
      },
    },
  };
}

function hasGatewayTokenCandidate(params: {
  cfg: PlayerOneConfig;
  env: NodeJS.ProcessEnv;
  authOverride?: GatewayAuthConfig;
}): boolean {
  const envToken = readGatewayTokenEnv(params.env);
  if (envToken) {
    return true;
  }
  if (typeof params.authOverride?.token === "string" && params.authOverride.token.trim().length > 0) {
    return true;
  }
  return hasConfiguredSecretInput(params.cfg.gateway?.auth?.token, params.cfg.secrets?.defaults);
}

function hasGatewayTokenOverrideCandidate(params: { authOverride?: GatewayAuthConfig }): boolean {
  return Boolean(typeof params.authOverride?.token === "string" && params.authOverride.token.trim().length > 0);
}

function hasGatewayPasswordOverrideCandidate(params: {
  env: NodeJS.ProcessEnv;
  authOverride?: GatewayAuthConfig;
}): boolean {
  if (hasGatewayPasswordEnvCandidate(params.env)) {
    return true;
  }
  return Boolean(typeof params.authOverride?.password === "string" && params.authOverride.password.trim().length > 0);
}

function shouldResolveGatewayTokenSecretRef(params: {
  cfg: PlayerOneConfig;
  env: NodeJS.ProcessEnv;
  authOverride?: GatewayAuthConfig;
}): boolean {
  if (hasGatewayTokenOverrideCandidate({ authOverride: params.authOverride })) {
    return false;
  }
  if (hasGatewayTokenEnvCandidate(params.env)) {
    return false;
  }
  const explicitMode = params.authOverride?.mode ?? params.cfg.gateway?.auth?.mode;
  if (explicitMode === "token") {
    return true;
  }
  if (explicitMode === "password" || explicitMode === "none" || explicitMode === "trusted-proxy") {
    return false;
  }

  if (hasGatewayPasswordOverrideCandidate(params)) {
    return false;
  }
  return !hasConfiguredSecretInput(params.cfg.gateway?.auth?.password, params.cfg.secrets?.defaults);
}

async function resolveGatewayTokenSecretRef(
  cfg: PlayerOneConfig,
  env: NodeJS.ProcessEnv,
  authOverride?: GatewayAuthConfig,
): Promise<string | undefined> {
  if (!shouldResolveGatewayTokenSecretRef({ cfg, env, authOverride })) {
    return undefined;
  }
  return await resolveRequiredConfiguredSecretRefInputString({
    config: cfg,
    env,
    value: cfg.gateway?.auth?.token,
    path: "gateway.auth.token",
  });
}

function shouldResolveGatewayPasswordSecretRef(params: {
  cfg: PlayerOneConfig;
  env: NodeJS.ProcessEnv;
  authOverride?: GatewayAuthConfig;
}): boolean {
  if (hasGatewayPasswordOverrideCandidate(params)) {
    return false;
  }
  const explicitMode = params.authOverride?.mode ?? params.cfg.gateway?.auth?.mode;
  if (explicitMode === "password") {
    return true;
  }
  if (explicitMode === "token" || explicitMode === "none" || explicitMode === "trusted-proxy") {
    return false;
  }

  if (hasGatewayTokenCandidate(params)) {
    return false;
  }
  return true;
}

async function resolveGatewayPasswordSecretRef(
  cfg: PlayerOneConfig,
  env: NodeJS.ProcessEnv,
  authOverride?: GatewayAuthConfig,
): Promise<string | undefined> {
  if (!shouldResolveGatewayPasswordSecretRef({ cfg, env, authOverride })) {
    return undefined;
  }
  return await resolveRequiredConfiguredSecretRefInputString({
    config: cfg,
    env,
    value: cfg.gateway?.auth?.password,
    path: "gateway.auth.password",
  });
}

/**
 * Persist a startup-auth change without letting the write end the boot (#698).
 *
 * The write is a compare-and-swap against the boot read, so a config another
 * boot step touched in between makes it throw `ConfigWriteConflictError`, and
 * a gateway that dies there is worse off than one running on the credential it
 * already holds. Same shape as the control-UI origins seeder next door: warn,
 * carry on with the in-memory value. The retry is what this adds, because the
 * credential, unlike a seeded origin, is how anyone reaches the gateway.
 *
 * Returns whether the write landed. A false return means the retry was
 * scheduled, never that the change was dropped.
 */
async function persistGatewayStartupAuth(params: {
  cfg: PlayerOneConfig;
  writeOptions?: ConfigWriteOptions;
  intent: GatewayAuthPersistIntent;
  what: string;
  bootJobs?: Pick<BootJobs, "start">;
}): Promise<boolean> {
  try {
    await writeConfigFile(params.cfg, params.writeOptions);
    return true;
  } catch (err) {
    console.warn(
      `[gateway] gateway-auth startup persist failed (${params.what}): ${err instanceof Error ? err.message : String(err)}. ` +
        "The gateway is starting on the credential it holds in memory, and the persist will be retried after boot.",
    );
    scheduleGatewayAuthPersistRetry(params.intent, {}, params.bootJobs);
    return false;
  }
}

export async function ensureGatewayStartupAuth(params: {
  cfg: PlayerOneConfig;
  env?: NodeJS.ProcessEnv;
  authOverride?: GatewayAuthConfig;
  tailscaleOverride?: GatewayTailscaleConfig;
  persist?: boolean;
  /**
   * Baseline from the boot read. `cfg` here is the runtime config, which has
   * been rebuilt on its way through boot and so carries no read provenance --
   * spreading it preserves nothing, and the writer refuses a candidate it
   * cannot trace to a read. Without this, a runtime that has to generate and
   * persist its auth token cannot start (#439).
   */
  writeOptions?: ConfigWriteOptions;
  /**
   * The booting gateway's owner of its background jobs (`gateway/boot-jobs.ts`):
   * a persist retried after boot runs under it, so the gateway's close stops it.
   */
  bootJobs?: Pick<BootJobs, "start">;
}): Promise<{
  cfg: PlayerOneConfig;
  auth: ReturnType<typeof resolveGatewayAuth>;
  generatedToken?: string;
  persistedGeneratedToken: boolean;
  /**
   * A persist that was requested, failed, and is now scheduled for a retry off
   * the boot path. The credential in `auth` is live either way; this says the
   * config does not carry it yet.
   */
  deferredAuthPersist: boolean;
  tailscaleOverride?: GatewayTailscaleConfig;
}> {
  assertExplicitGatewayAuthModeWhenBothConfigured(params.cfg);
  const env = params.env ?? process.env;
  const persistRequested = params.persist === true;
  let unavailableGatewayAuthRef = false;
  const resolveOrRecoverGatewayAuthRef = async (
    surface: "token" | "password",
    resolve: () => Promise<string | undefined>,
  ) => {
    try {
      return await resolve();
    } catch (err) {
      unavailableGatewayAuthRef = true;
      // The recovery sentence below says a credential was unavailable but never
      // which one or why, and the reason is discarded here, so a boot that
      // recovers leaves nothing to diagnose from. The reason names the ref
      // (path plus source:provider:id), never its value.
      console.warn(
        `[gateway] gateway-auth ${surface} ref could not be resolved: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  };
  const [resolvedTokenRefValue, resolvedPasswordRefValue] = await Promise.all([
    resolveOrRecoverGatewayAuthRef("token", () => resolveGatewayTokenSecretRef(params.cfg, env, params.authOverride)),
    resolveOrRecoverGatewayAuthRef("password", () =>
      resolveGatewayPasswordSecretRef(params.cfg, env, params.authOverride),
    ),
  ]);
  const effectiveTailscaleMode = mergeGatewayTailscaleConfig(
    params.cfg.gateway?.tailscale ?? {},
    params.tailscaleOverride ?? {},
  ).mode;
  const disableTailscaleFunnel = unavailableGatewayAuthRef && effectiveTailscaleMode === "funnel";
  const cfg = unavailableGatewayAuthRef
    ? replaceUnavailableGatewayAuthRef(params.cfg, { disableTailscaleFunnel })
    : params.cfg;
  const tailscaleOverride = disableTailscaleFunnel
    ? params.tailscaleOverride
      ? { ...params.tailscaleOverride, mode: "off" as const }
      : undefined
    : params.tailscaleOverride;
  if (unavailableGatewayAuthRef) {
    console.warn(
      "[gateway] configured gateway-auth credential is unavailable; recovering with protected token authentication.",
    );
    if (disableTailscaleFunnel) {
      console.warn(
        "[gateway] Tailscale Funnel requires password authentication and was disabled after gateway-auth recovery.",
      );
    }
  }
  const authOverride: GatewayAuthConfig | undefined =
    params.authOverride || resolvedTokenRefValue || resolvedPasswordRefValue
      ? {
          ...params.authOverride,
          ...(resolvedTokenRefValue ? { token: resolvedTokenRefValue } : {}),
          ...(resolvedPasswordRefValue ? { password: resolvedPasswordRefValue } : {}),
        }
      : undefined;
  const resolved = resolveGatewayAuthFromConfig({
    cfg,
    env,
    authOverride,
    tailscaleOverride,
  });
  if (resolved.mode !== "token" || (resolved.token?.trim().length ?? 0) > 0) {
    let deferredAuthPersist = false;
    if (
      unavailableGatewayAuthRef &&
      resolved.mode === "token" &&
      (resolved.token?.trim().length ?? 0) > 0 &&
      persistRequested &&
      !params.authOverride
    ) {
      deferredAuthPersist = !(await persistGatewayStartupAuth({
        cfg,
        writeOptions: params.writeOptions,
        // The token here came from the environment, not from this config, so
        // the change to save is the removal of the ref that would not resolve.
        intent: {
          token: null,
          clearPassword: true,
          disableTailscaleFunnel,
        },
        what: "the unresolvable gateway-auth ref was replaced",
        bootJobs: params.bootJobs,
      }));
    }
    assertHooksTokenSeparateFromGatewayAuth({ cfg: params.cfg, auth: resolved });
    return { cfg, auth: resolved, persistedGeneratedToken: false, deferredAuthPersist, tailscaleOverride };
  }

  const generatedToken = crypto.randomBytes(24).toString("hex");
  const nextCfg: PlayerOneConfig = {
    ...cfg,
    gateway: {
      ...cfg.gateway,
      auth: {
        ...cfg.gateway?.auth,
        mode: "token",
        token: generatedToken,
      },
    },
  };
  const persist = shouldPersistGeneratedToken({
    persistRequested,
    resolvedAuth: resolved,
  });
  let persistedGeneratedToken = false;
  let deferredAuthPersist = false;
  if (persist) {
    persistedGeneratedToken = await persistGatewayStartupAuth({
      cfg: nextCfg,
      writeOptions: params.writeOptions,
      intent: {
        token: generatedToken,
        clearPassword: unavailableGatewayAuthRef,
        disableTailscaleFunnel,
      },
      what: "a replacement token was generated",
      bootJobs: params.bootJobs,
    });
    deferredAuthPersist = !persistedGeneratedToken;
  }

  const nextAuth = resolveGatewayAuthFromConfig({
    cfg: nextCfg,
    env,
    authOverride: params.authOverride,
    tailscaleOverride,
  });
  assertHooksTokenSeparateFromGatewayAuth({ cfg: nextCfg, auth: nextAuth });
  return {
    cfg: nextCfg,
    auth: nextAuth,
    generatedToken,
    persistedGeneratedToken,
    deferredAuthPersist,
    tailscaleOverride,
  };
}

export function assertHooksTokenSeparateFromGatewayAuth(params: {
  cfg: PlayerOneConfig;
  auth: ResolvedGatewayAuth;
}): void {
  if (params.cfg.hooks?.enabled !== true) {
    return;
  }
  const hooksToken = typeof params.cfg.hooks.token === "string" ? params.cfg.hooks.token.trim() : "";
  if (!hooksToken) {
    return;
  }
  const gatewayToken =
    params.auth.mode === "token" && typeof params.auth.token === "string" ? params.auth.token.trim() : "";
  if (!gatewayToken) {
    return;
  }
  if (hooksToken !== gatewayToken) {
    return;
  }
  throw new Error(
    "Invalid config: hooks.token must not match gateway auth token. Set a distinct hooks.token for hook ingress.",
  );
}
