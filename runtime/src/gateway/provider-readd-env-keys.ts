import { AMAZON_BEDROCK_PROVIDER_ID } from "../agents/amazon-bedrock-region.js";
import { listProfilesForProvider } from "../agents/auth-profiles/profiles.js";
import { ensureAuthProfileStore, readEnvironmentReferenceProfiles } from "../agents/auth-profiles/store.js";
import { bedrockHostCredentialsEnabled } from "../agents/aws-credentials.js";
import { normalizeProviderIdForAuth } from "../agents/provider-id.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { PROVIDER_AUTH_ENV_VAR_CANDIDATES } from "../secrets/provider-env-vars.js";
import { isPlatformCredentialEnvironmentKey } from "../vault/platform-credential-env.js";
import type { RetiredSetting } from "./provider-readd-check.js";

/**
 * The provider keys the environment holds for a provider that is not
 * connected (plan one-provider-connection, phase 7). Chat called a provider on
 * such a key until this phase; now a key in the environment is never used to
 * call a provider (operator, 2026-11-12), so a provider that ran only on one
 * stopped, and the re-add notice names it, as `env.<NAME>`, for the operator
 * to import it with one click on the Providers page. Names only, never a
 * value. It settles once the provider is connected, whatever the environment
 * still holds. Bedrock's API key (`AWS_BEARER_TOKEN_BEDROCK`) is named too,
 * since no Bedrock request reads it any more (operator, 2026-11-13), unless the
 * host's other AWS credentials serve Bedrock. Not named: a platform credential
 * (`GOOGLE_API_KEY`, `GROQ_API_KEY`), which is the platform's, never the
 * operator's; a token (`GH_TOKEN`, `HF_TOKEN`), which a host carries for other
 * tools far more often than for a provider; Ollama's, a local server's
 * placeholder, whose models are found without it; and ClawHub's, the skills
 * hub's, which is no model provider.
 *
 * The same goes for the variable an auth profile only referenced (the CLI's
 * `--secret-input-mode ref`), whatever its name: such a profile is not a
 * connection either and the store drops it on load (operator, 2026-11-13).
 */
const NOT_NAMED_PROVIDERS: ReadonlySet<string> = new Set(["ollama", "clawhub"]);

/**
 * The feature a provider's environment key served, for a provider with no chat
 * models. Any other is named under chat, which is what stopped reading the key
 * in this phase (Perplexity's serves web search too, which phase 4 moved).
 */
const FEATURE_BY_PROVIDER: Readonly<Record<string, RetiredSetting["purpose"]>> = {
  fal: "image-generation",
  voyage: "embedding",
};

function isNamedEnvKey(name: string): boolean {
  return !isPlatformCredentialEnvironmentKey(name) && !name.endsWith("TOKEN");
}

/** Every named environment key whose provider is not connected, once each. */
export function envKeysWithoutConnection(params: {
  /** The names the environment holds a value for: the process's, and the config's `env.vars`. */
  present: ReadonlySet<string>;
  candidates: Readonly<Record<string, readonly string[]>>;
  /** The variables an auth profile only referenced, by its provider, whether or not the environment holds them. */
  referenced?: ReadonlyArray<{ provider: string; name: string }>;
  connected: (provider: string) => boolean;
}): RetiredSetting[] {
  const found: RetiredSetting[] = [];
  const add = (provider: string, name: string) => {
    if (!params.connected(provider) && !found.some((seen) => seen.setting === `env.${name}`)) {
      found.push({ purpose: FEATURE_BY_PROVIDER[provider] ?? "chat", setting: `env.${name}` });
    }
  };
  for (const { provider, name } of params.referenced ?? []) {
    const id = normalizeProviderIdForAuth(provider);
    // A token's name is the operator's choice for this provider here, so only
    // the platform's own credentials are left out.
    if (!NOT_NAMED_PROVIDERS.has(id) && !isPlatformCredentialEnvironmentKey(name)) {
      add(id, name);
    }
  }
  for (const [provider, names] of Object.entries(params.candidates)) {
    if (NOT_NAMED_PROVIDERS.has(provider)) {
      continue;
    }
    const name = names.find((candidate) => params.present.has(candidate) && isNamedEnvKey(candidate));
    if (name) {
      add(provider, name);
    }
  }
  return found;
}

function presentNames(raw: unknown): Set<string> {
  const present = new Set(Object.keys(process.env).filter((name) => (process.env[name] ?? "").trim().length > 0));
  const vars = (raw as { env?: { vars?: unknown } } | undefined)?.env?.vars;
  if (vars && typeof vars === "object" && !Array.isArray(vars)) {
    for (const [name, value] of Object.entries(vars as Record<string, unknown>)) {
      if (typeof value === "string" && value.trim()) {
        present.add(name);
      }
    }
  }
  return present;
}

/**
 * The production reader: this process's environment, the raw config's
 * `env.vars` and the store file's environment-reference profiles, against the
 * credential store (which no longer counts those profiles) and, for Bedrock,
 * the host's other AWS credentials.
 */
export function productionEnvKeysWithoutConnection(raw: unknown): RetiredSetting[] {
  // The file first: a load drops these profiles, and a later save leaves them out of it.
  const referenced = readEnvironmentReferenceProfiles();
  const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  const connectedIds = new Set(
    Object.values(store.profiles).map((credential) => normalizeProviderIdForAuth(credential?.provider ?? "")),
  );
  return envKeysWithoutConnection({
    present: presentNames(raw),
    candidates: PROVIDER_AUTH_ENV_VAR_CANDIDATES,
    referenced,
    connected: (provider) =>
      connectedIds.has(normalizeProviderIdForAuth(provider)) ||
      listProfilesForProvider(store, provider).length > 0 ||
      (normalizeProviderIdForAuth(provider) === AMAZON_BEDROCK_PROVIDER_ID &&
        bedrockHostCredentialsEnabled(raw as PlayerOneConfig | undefined)),
  });
}
