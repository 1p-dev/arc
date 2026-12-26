/**
 * What may still answer a chat once no account is left: a connected provider that runs without one. That is a local
 * server (Ollama, a custom endpoint on this machine), or Amazon Bedrock and Google Vertex on the host's own cloud
 * login, which bills per use. An API key in the environment is never one: it is only imported. Only chats on the
 * Default Pool reach one: every other pool offers its stored accounts alone.
 *
 * Read for the words of a removal's confirm alone. It decides nothing, so a failed read answers "none" and never
 * blocks the removal.
 */

import { isProviderExtensionAvailableForRouter } from "../../agents/auth-profiles/extension-ready.js";
import { loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { resolveHostCloudCredential } from "../../agents/host-cloud-credentials.js";
import { hasStaticProviderAuth } from "../../agents/model-auth.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { resolveProviderDisplay } from "../../agents/providers/provider-display.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool } from "../../agents/routing/pools-store.js";
import {
  formatPoolRefusalReason,
  keylessProviderInPool,
  resolveProviderConnectivity,
} from "../../agents/routing/router.js";
import { isFixtureProvider } from "../../canon/fixture-providers.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("gateway/providers");

export type AccountlessChatProvider = {
  name: string;
  /** The host login it runs on, which bills per use; absent for a local server. */
  hostLogin?: "AWS" | "Google Cloud";
};

function hostLoginOf(provider: string, cfg: PlayerOneConfig): AccountlessChatProvider["hostLogin"] {
  if (resolveHostCloudCredential(provider)) {
    return "Google Cloud";
  }
  const usesAws =
    normalizeProviderIdForAuth(provider) === "amazon-bedrock" || cfg.models?.providers?.[provider]?.auth === "aws-sdk";
  return usesAws ? "AWS" : undefined;
}

/**
 * The connected providers a chat on the Default Pool may use without an account, leaving out `leaving`: the providers
 * the removal takes. None while that pool refuses Arc chats (Chat off, or Allowed harnesses without Arc).
 */
export function accountlessChatProviders(leaving: Iterable<string>): AccountlessChatProvider[] {
  try {
    const pool = readAccountPool(DEFAULT_ACCOUNT_POOL_ID);
    if (formatPoolRefusalReason({ poolId: DEFAULT_ACCOUNT_POOL_ID, pool, source: "default", exists: true })) {
      return [];
    }
    const cfg = loadConfig();
    // A provider with a stored account of any kind is served by its accounts alone.
    const skipped = new Set(
      [...leaving, ...Object.values(loadAuthProfileStore().profiles).map((entry) => entry.provider)].map((id) =>
        normalizeProviderIdForAuth(id),
      ),
    );
    return resolveProviderConnectivity(cfg)
      .ids.filter(
        (id) =>
          !skipped.has(normalizeProviderIdForAuth(id)) &&
          !isFixtureProvider(id) &&
          keylessProviderInPool(id, pool) &&
          isProviderExtensionAvailableForRouter(id) &&
          // No agent folder is passed, so only the sources that need no account count.
          hasStaticProviderAuth({ provider: id, cfg }),
      )
      .map((id) => {
        const hostLogin = hostLoginOf(id, cfg);
        const display = resolveProviderDisplay(normalizeProviderIdForAuth(id));
        return {
          name: display.productTitle ?? display.name,
          ...(hostLogin ? { hostLogin } : {}),
        };
      });
  } catch (err) {
    log.warn(`evt=accountless_providers_unread error=${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/**
 * "Ollama may still answer without an account; Amazon Bedrock may still answer on this computer's AWS login, which
 * bills per use", or undefined for none. No parentheses: a pool's place line carries it inside a pair.
 */
export function accountlessAnswerText(providers: readonly AccountlessChatProvider[]): string | undefined {
  const parts = providers.map(({ name, hostLogin }) =>
    hostLogin
      ? `${name} may still answer on this computer's ${hostLogin} login, which bills per use`
      : `${name} may still answer without an account`,
  );
  return parts.length > 0 ? parts.join("; ") : undefined;
}
