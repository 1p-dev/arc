/**
 * Move a provider's LEGACY env-var credential onto the modern store.
 *
 * Behind the `providers.migrateFromEnv` RPC and the Settings "MIGRATE" button.
 * The key is written to the vault here, server-side, and the provider is then
 * connected through `providers.connect` with the vault reference -- the same
 * locked path the Settings "add provider" card uses, which accepts only a
 * reference and refuses raw keys from every caller, this one included. Only
 * then is the `1p.json` env.vars entry cleaned up, best-effort. That order is
 * the safety property: a failed vault write or connect leaves the env key
 * working, a failed cleanup cannot lose a key, and a provider that already has
 * a stored profile is never overwritten.
 *
 * Moved out of `plugin/src/onboard-auth.ts` in plugin-migration chunk 11, unit
 * 2. Self-contained: nothing here was shared with the code left behind.
 */

import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import { isPlatformCredentialEnvironmentKey } from "../../vault/platform-credential-env.js";
import { discardProviderVaultCredential, storeProviderVaultCredential } from "../../vault/provider-credentials.js";
import { AMAZON_BEDROCK_PROVIDER_ID, resolveAmazonBedrockRegion } from "../amazon-bedrock-region.js";
import { resolveKnownProviderRegion } from "../providers/known-providers.js";
import { checkOnboardStatus, ENV_VAR_CANONICAL_PROVIDER } from "./onboard-status.js";

/** Canonical provider id -> the env var names that may carry its key (inverse of
 *  ENV_VAR_CANONICAL_PROVIDER). Drives the env->store migration. A platform
 *  credential (GOOGLE_API_KEY) is left out: migrating it would store the
 *  platform's key as the operator's own account. */
const PROVIDER_ENV_VARS: Record<string, string[]> = (() => {
  const map: Record<string, string[]> = {};
  for (const [envVar, provider] of Object.entries(ENV_VAR_CANONICAL_PROVIDER)) {
    if (isPlatformCredentialEnvironmentKey(envVar)) {
      continue;
    }
    (map[provider] ??= []).push(envVar);
  }
  return map;
})();

/**
 * The endpoint a migrated key connects to, where the provider's keys are bound
 * to a region. A Bedrock API key in AWS_BEARER_TOKEN_BEDROCK was used in the
 * host's region (resolveAmazonBedrockRegion: `models.bedrockDiscovery.region`,
 * then AWS_REGION, then AWS_DEFAULT_REGION, then us-east-1), so it connects
 * there when the card offers that region. Any other region is refused rather
 * than connected at the card's default: the key works only where it was
 * created, so connecting it elsewhere would make a dead connection. Every
 * other provider takes its default.
 */
export function migratedConnectionEndpoint(
  provider: string,
  cfg: PlayerOneConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; baseUrl?: string } | { ok: false; error: string } {
  if (provider !== AMAZON_BEDROCK_PROVIDER_ID) {
    return { ok: true };
  }
  const region = resolveAmazonBedrockRegion(cfg, env);
  const resolved = resolveKnownProviderRegion(provider, region);
  if ("baseUrl" in resolved) {
    return { ok: true, baseUrl: resolved.baseUrl };
  }
  return {
    ok: false,
    error:
      `The Bedrock API key in AWS_BEARER_TOKEN_BEDROCK is used in ${region}, which the Amazon Bedrock card does not ` +
      `offer, so it was not imported: connect it on the card in the region it was created in. ${resolved.error}`,
  };
}

export type MigrateLogger = { info: (m: string) => void; warn: (m: string) => void };

export type MigrateProviderResult =
  | {
      ok: true;
      /** True when a credential was newly written to the store this call. */
      migrated: boolean;
      provider: string;
      profileId?: string;
      /** True when an 1p.json env.vars entry was removed. */
      configEnvRemoved: boolean;
      /** True when a live env value remains that could NOT be removed from
       *  config (baked into the container/systemd env). Inert -- auth-profiles
       *  wins at dispatch -- but the operator should know it persists. */
      bakedEnvRemains: boolean;
    }
  | { ok: false; error: string };

/** The account a migrated key becomes: the provider's default one. */
const MIGRATED_ACCOUNT_LABEL = "default";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Move a provider's LEGACY env-var credential onto the modern store:
 *   1. read the live key from process.env (the gateway's own env),
 *   2. write it to the vault (storeProviderVaultCredential, the server-side
 *      provider writer auth-profile writes use), then connect the provider
 *      with the vault reference via providers.connect over loopback
 *      (auth-profiles + providers.db -- the same locked path the Settings "add
 *      provider" card uses; base URL / api / discovery come from
 *      KNOWN_PROVIDERS). The connect marks the account cut over to the vault,
 *      which turns the env fallback off for it. Then
 *   3. best-effort remove the 1p.json env.vars entry via the locked,
 *      no-restart mutateConfigFile writer (single-key delete).
 *
 * Hot, clobber-safe, no restart: the credential lands in auth-profiles, which
 * dispatch resolves BEFORE env, so the provider keeps serving across the whole
 * operation; the config write is a single-key delete under the cross-process
 * config lock. A failed vault write or connect changes nothing the env key
 * depends on, and a vault item this call created for a connect that then
 * failed is removed again. Idempotent: a provider that already has an
 * auth-profile is left untouched (never overwritten) and only its leftover
 * env.vars key is cleaned up.
 *
 * The key itself never leaves this process except into the vault: it is not
 * logged, not returned, and not put in any error message.
 */
export async function handleMigrateProviderFromEnv(opts: {
  provider: string;
  stateDir: string;
  log: MigrateLogger;
}): Promise<MigrateProviderResult> {
  const { stateDir, log } = opts;
  const canonical = (opts.provider ?? "").trim().toLowerCase();
  if (!canonical) {
    return { ok: false, error: "provider is required" };
  }
  const envVarNames = PROVIDER_ENV_VARS[canonical];
  if (!envVarNames || envVarNames.length === 0) {
    return {
      ok: false,
      error: `provider "${canonical}" has no known env-var credential to migrate`,
    };
  }

  // 1. Read the live key (first non-empty candidate).
  let key = "";
  let keyVar = "";
  for (const name of envVarNames) {
    const v = process.env[name]?.trim();
    if (v) {
      key = v;
      keyVar = name;
      break;
    }
  }

  // 2. Store the credential -- unless this provider is already on the store path
  //    (don't overwrite a profile the operator may have set more recently).
  const alreadyHasProfile = checkOnboardStatus(stateDir).providers.some(
    (p) => p.source === "profile" && p.provider === canonical,
  );
  let migrated = false;
  let profileId: string | undefined = alreadyHasProfile ? `${canonical}:${MIGRATED_ACCOUNT_LABEL}` : undefined;
  if (!alreadyHasProfile) {
    if (!key) {
      // Nothing in the store and nothing in env -- nothing to migrate.
      return {
        ok: true,
        migrated: false,
        provider: canonical,
        configEnvRemoved: false,
        bakedEnvRemains: false,
      };
    }
    const endpoint = migratedConnectionEndpoint(
      canonical,
      canonical === AMAZON_BEDROCK_PROVIDER_ID ? loadConfig() : undefined,
    );
    if (!endpoint.ok) {
      return { ok: false, error: endpoint.error };
    }
    // 2a. Into the vault. providers.connect takes only a reference to an item
    //     already there, so the server writes the item itself, as it does for
    //     any provider key it is handed outside the browser's capture.
    let stored: Awaited<ReturnType<typeof storeProviderVaultCredential>>;
    try {
      stored = await storeProviderVaultCredential({
        provider: canonical,
        label: MIGRATED_ACCOUNT_LABEL,
        value: key,
        credentialType: "api_key",
      });
    } catch (error) {
      return {
        ok: false,
        error: `The key in ${keyVar} could not be stored in the vault, so it stays in the environment, where nothing uses it until it is connected. ${errorMessage(error)}`,
      };
    }
    // 2b. Connect with the reference.
    try {
      const res = await withLoopbackGateway((client) =>
        client.request<{ profileId?: string }>("providers.connect", {
          provider: { id: canonical, type: canonical, ...(endpoint.baseUrl ? { baseUrl: endpoint.baseUrl } : {}) },
          credentialRef: stored.ref,
          profileLabel: MIGRATED_ACCOUNT_LABEL,
        }),
      );
      profileId = res?.profileId ?? `${canonical}:${MIGRATED_ACCOUNT_LABEL}`;
      migrated = true;
      log.info(
        `[providers-migrate] stored ${canonical} credential from env in the vault and connected it (${profileId})`,
      );
    } catch (error) {
      // Take back an item this call created; one that already existed keeps
      // its place, and one an account already references is never deleted.
      if (stored.created) {
        try {
          await discardProviderVaultCredential(stored.ref);
        } catch (discardError) {
          log.warn(
            `[providers-migrate] ${canonical}: connect failed and its vault item ${stored.ref.id} could not be removed: ${errorMessage(discardError)}`,
          );
        }
      }
      return {
        ok: false,
        error: `${canonical} could not be connected with the key from ${keyVar}, so it stays in the environment, where nothing uses it until it is connected. ${errorMessage(error)}`,
      };
    }
  }

  // 3. Best-effort remove the env.vars key(s) from 1p.json (locked,
  //    no-restart). The live process.env value lingers until the next reboot but
  //    is harmless -- auth-profiles wins at dispatch.
  let configEnvRemoved = false;
  try {
    const result = await mutateConfigFile(
      (config: Record<string, any>) => {
        const vars = config?.env?.vars;
        if (!vars || typeof vars !== "object") {
          return SKIP_WRITE;
        }
        let removed = false;
        for (const name of envVarNames) {
          if (Object.prototype.hasOwnProperty.call(vars, name)) {
            delete vars[name];
            removed = true;
          }
        }
        if (!removed) {
          return SKIP_WRITE;
        }
        // Drop a now-empty env.vars / env so the config stays clean and schema-valid.
        if (Object.keys(vars).length === 0) {
          delete config.env.vars;
          if (Object.keys(config.env).length === 0) {
            delete config.env;
          }
        }
        return true;
      },
      { label: "auth-migrate-from-env" },
    );
    configEnvRemoved = result === true;
  } catch (error) {
    // The credential write already succeeded (auth-profiles wins at dispatch), so
    // a failed config cleanup is non-fatal: the leftover env key is an inert
    // fallback that a later MIGRATE retries.
    log.warn(
      `[providers-migrate] ${canonical}: stored credential but could not remove env.vars entry: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  // A live env value we could NOT remove from config is baked into the
  // container/systemd env: it survives reboots and the store credential
  // overrides it.
  const bakedEnvRemains = !configEnvRemoved && Boolean(key);

  return { ok: true, migrated, provider: canonical, profileId, configEnvRemoved, bakedEnvRemains };
}
