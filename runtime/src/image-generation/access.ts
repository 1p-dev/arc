import type { AuthProfileStore } from "../agents/auth-profiles.js";
import { hasStaticProviderAuth } from "../agents/model-auth.js";
import {
  connectionReasonOf,
  type ProviderAccessDeps,
  type ProviderConnectionReason,
  isProviderSwitchedOff,
  productionProviderAccessDeps,
  providerAccessDepsForStore,
  providerAccessStatus,
} from "../agents/providers/provider-access.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ImageGenerationProvider } from "./types.js";

/** The seam's readers: over the store a caller handed in, else the agent's own. */
export function accessDeps(authStore: AuthProfileStore | undefined): ProviderAccessDeps {
  return authStore ? providerAccessDepsForStore(authStore) : productionProviderAccessDeps;
}

export type ImageGenerationAccessParams = {
  provider: ImageGenerationProvider;
  cfg?: PlayerOneConfig;
  agentDir?: string;
  authStore?: AuthProfileStore;
};

/**
 * Whether an image adapter can be called now, and why not. One that runs on
 * its provider's connection (the default, types.ts `ImageGenerationAuth`) asks
 * the provider access seam, which reads the connection and nothing else, so a
 * provider with only an environment key or an inline config key is not
 * connected (plan one-provider-connection, phase 5), and the reason is the
 * seam's. A sign-in adapter (ChatGPT's Codex images) keeps chat's own account
 * check, and with no account is `not-connected`; an adapter that needs no
 * account at all (`auth: "none"`) is always connected. The sign-in adapter
 * takes no key from the seam but is still
 * asked for the provider's switch, which it missed before (routable model
 * lists plan, phase 5), so a provider the operator switched off serves no
 * image on any path. The re-add check names the reason through
 * `models.purposes`.
 */
export function imageGenerationProviderAccess(
  params: ImageGenerationAccessParams,
): { ok: true } | { ok: false; reason: ProviderConnectionReason } {
  if ((params.provider.auth ?? "connection") === "connection") {
    const status = providerAccessStatus(
      { provider: params.provider.id, cfg: params.cfg, agentDir: params.agentDir },
      accessDeps(params.authStore),
    );
    return status.ok ? { ok: true } : { ok: false, reason: connectionReasonOf(status.reason) };
  }
  if (isProviderSwitchedOff(params.provider.id, accessDeps(params.authStore))) {
    return { ok: false, reason: "switched-off" };
  }
  // An adapter that calls no provider (the test harness's stand-in) needs no account.
  if (params.provider.auth === "none") {
    return { ok: true };
  }
  return hasStaticProviderAuth({ provider: params.provider.id, cfg: params.cfg, agentDir: params.agentDir })
    ? { ok: true }
    : { ok: false, reason: "not-connected" };
}

/** Whether an image adapter can be called now (`imageGenerationProviderAccess`). */
export function isImageGenerationProviderConnected(params: ImageGenerationAccessParams): boolean {
  return imageGenerationProviderAccess(params).ok;
}
