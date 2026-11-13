import { listProfilesForProvider } from "../agents/auth-profiles/profiles.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import { normalizeProviderIdForAuth } from "../agents/provider-id.js";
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
 * still holds. Not named: a platform credential (`GOOGLE_API_KEY`,
 * `GROQ_API_KEY`), which is the platform's, never the operator's; a token
 * (`GH_TOKEN`, `HF_TOKEN`), which a host carries for other tools far more
 * often than for a provider; Bedrock's, part of the host's AWS credentials,
 * which the AWS SDK still reads; Ollama's, a local server's placeholder, whose
 * models are found without it; and ClawHub's, the skills hub's, which is no
 * model provider.
 */
const NOT_NAMED_PROVIDERS: ReadonlySet<string> = new Set(["ollama", "clawhub", "amazon-bedrock"]);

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
  connected: (provider: string) => boolean;
}): RetiredSetting[] {
  const found: RetiredSetting[] = [];
  for (const [provider, names] of Object.entries(params.candidates)) {
    if (NOT_NAMED_PROVIDERS.has(provider)) {
      continue;
    }
    const name = names.find((candidate) => params.present.has(candidate) && isNamedEnvKey(candidate));
    if (!name || params.connected(provider) || found.some((seen) => seen.setting === `env.${name}`)) {
      continue;
    }
    found.push({ purpose: FEATURE_BY_PROVIDER[provider] ?? "chat", setting: `env.${name}` });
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

/** The production reader: this process's environment and the raw config's `env.vars`, against the credential store. */
export function productionEnvKeysWithoutConnection(raw: unknown): RetiredSetting[] {
  const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  const connectedIds = new Set(
    Object.values(store.profiles).map((credential) => normalizeProviderIdForAuth(credential?.provider ?? "")),
  );
  return envKeysWithoutConnection({
    present: presentNames(raw),
    candidates: PROVIDER_AUTH_ENV_VAR_CANDIDATES,
    connected: (provider) =>
      connectedIds.has(normalizeProviderIdForAuth(provider)) || listProfilesForProvider(store, provider).length > 0,
  });
}
