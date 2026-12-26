/**
 * Whether a chat on Default Pool may run a picked model whose provider needs no key and has no stored account (a local
 * server added in the config).
 *
 * The pool checks on a pick ask for the pool's stored accounts, and such a provider has none, so the pick read as
 * outside every pool: it was refused, or the turn ran on the route's model and that account paid. One answer for all
 * of them, so a pick that is accepted is the one that runs: `sessions/model-pool-refusal.ts` before the pick is
 * written, `commands/agent.ts` and `auto-reply/reply/model-selection.ts` on the turn.
 *
 * "Needs no key" is not "bills nobody": a request can be signed with the host's own cloud login, or passed on by a
 * local server to a paid service. Those picks stay with the pool's accounts (`mayBillWithoutKey`).
 *
 * Default Pool only: in a named pool the fallback walk, the run and the key lookup serve stored accounts alone.
 */

import { isFixtureProvider } from "../canon/fixture-providers.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { AMAZON_BEDROCK_PROVIDER_ID, isBedrockConverseApi } from "./amazon-bedrock-region.js";
import { parsePinnedModelOverride } from "./auth-profiles/payer-affinity.js";
import { sessionAccountSource } from "./auth-profiles/place-session-account.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { pinnedChoiceNeedsSignIn } from "./model-auth.js";
import { normalizeProviderId } from "./provider-id.js";
import { DEFAULT_ACCOUNT_POOL_ID, isHardPoolFenceId, readAccountPool } from "./routing/pools-store.js";
import { keylessProviderServesChat } from "./routing/router.js";

/** Providers that use the host's own cloud login, whatever address their entry points at. */
const HOST_CLOUD_PROVIDERS: ReadonlySet<string> = new Set([
  AMAZON_BEDROCK_PROVIDER_ID,
  "google-vertex",
  "anthropic-vertex",
]);

/** A model a local Ollama passes on to Ollama Cloud, by its tag: `kimi-k2.7-code:cloud`, `gpt-oss:120b-cloud`. */
const OLLAMA_CLOUD_TAG = /:(?:[^:/]*-)?cloud$/iu;

/** Whether a request with no key can still land on somebody's bill. */
function mayBillWithoutKey(cfg: PlayerOneConfig, provider: string, model: string): boolean {
  const id = normalizeProviderId(provider);
  const modelId = model.trim().toLowerCase();
  if (HOST_CLOUD_PROVIDERS.has(id) || OLLAMA_CLOUD_TAG.test(modelId)) {
    return true;
  }
  // Every entry whose key names this provider, however it is spelled. Converse requests are signed with the AWS login.
  return Object.entries(cfg.models?.providers ?? {}).some(
    ([key, entry]) =>
      normalizeProviderId(key) === id &&
      (entry.auth === "aws-sdk" ||
        isBedrockConverseApi(entry.api) ||
        (entry.models ?? []).some((row) => row.id.trim().toLowerCase() === modelId && isBedrockConverseApi(row.api))),
  );
}

export function keylessPickRunsInDefaultPool(params: {
  cfg: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  model: string;
  poolId: string | undefined;
  /** The pick as the chat's row holds it. One that names an account is that account's to answer. */
  pick: Pick<
    SessionEntry,
    "modelOverride" | "authProfileOverride" | "authProfileOverrideSource" | "authProfileOverrideCompactionCount"
  >;
}): boolean {
  const { cfg, store, provider, model, poolId, pick } = params;
  const namesAccount =
    Boolean(pick.modelOverride && parsePinnedModelOverride(pick.modelOverride).profileId) ||
    sessionAccountSource(pick) === "user";
  if (
    namesAccount ||
    isHardPoolFenceId(poolId) ||
    // A fixture passes by its own check alone (`fixture-pool-fence.ts`), which also asks that it is switched on.
    isFixtureProvider(provider) ||
    mayBillWithoutKey(cfg, provider, model) ||
    pinnedChoiceNeedsSignIn({ provider, store, cfg })
  ) {
    return false;
  }
  try {
    const pool = readAccountPool(DEFAULT_ACCOUNT_POOL_ID);
    return pool !== undefined && keylessProviderServesChat({ cfg, provider, pool, store });
  } catch {
    return false;
  }
}
