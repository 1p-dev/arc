import { DEV_FAKE_PROVIDER_ID, isFixtureProvider, TEST_HARNESS_PROVIDER_ID } from "../canon/fixture-providers.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import { devFakeBaseUrl } from "../dev-fake/catalog.js";
import { devFakeListeningPort, isDevFakeProviderEnabled } from "../dev-fake/gate.js";
import { isTestHarnessProviderEnabled } from "./test-harness/catalog.js";

/**
 * Whether an account pool's payer fence passes over this provider: true only for a fixture provider
 * (`canon/fixture-providers.ts`) that is switched on in this process and still points at its own fixture server.
 *
 * A fixture provider stores no account and bills nothing, so no pool can list one, and the fence (which keeps a turn
 * to the accounts of its pool) would refuse it in every fenced pool even when it was chosen on purpose, as a pin. In a
 * fenced pool it is therefore treated as it is in an unfenced one, at every layer that applies the fence: pin
 * admission, the fallback walk, the run's account pick, key resolution and compaction. Nothing else changes: it is
 * still kept out of automatic use (`providerRoutability`), and a stored credential under its id is still read only
 * through the pool's own order, so the exemption reaches only the keyless path.
 *
 * The id alone is not enough, because `models.providers` accepts any key and is written at run time (a config patch),
 * not only by the dev fake's boot reconcile: an entry under a fixture id could point at another loopback server (a
 * router, a tunnel) or carry a credential in its headers, and would then be paid for by that credential. So:
 * - the dev fake passes only while this process's own fake server is listening and the configured entry is exactly
 *   the one that server answers (its loopback base URL on the listening port, the API and auth mode the boot reconcile
 *   writes, and no headers);
 * - the test harness passes only with no configured entry at all: its models and its inert key are built in
 *   (`test-harness/catalog.ts`, `model-auth.ts`), and nothing writes it into the config.
 * Anything else under a fixture id is fenced like a real provider.
 */
export function fixtureProviderPassesPoolFence(
  provider: string | undefined,
  cfg: PlayerOneConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!provider || !isFixtureProvider(provider)) {
    return false;
  }
  const id = provider.trim().toLowerCase();
  const entries = configuredEntriesFor(cfg, id);
  if (id === DEV_FAKE_PROVIDER_ID) {
    if (!isDevFakeProviderEnabled(env)) {
      return false;
    }
    const port = devFakeListeningPort();
    return port !== undefined && entries.length > 0 && entries.every((entry) => isBuiltInDevFakeEntry(entry, port));
  }
  if (id === TEST_HARNESS_PROVIDER_ID) {
    return isTestHarnessProviderEnabled(env) && entries.length === 0;
  }
  return false;
}

/** Every `models.providers` entry whose key names this provider, however it is spelled. */
function configuredEntriesFor(cfg: PlayerOneConfig | undefined, id: string): ModelProviderConfig[] {
  const providers = cfg?.models?.providers ?? {};
  return Object.entries(providers)
    .filter(([key]) => key.trim().toLowerCase() === id)
    .map(([, entry]) => entry);
}

function isBuiltInDevFakeEntry(entry: ModelProviderConfig | undefined, port: number): boolean {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  const raw = entry as ModelProviderConfig & { apiKey?: unknown };
  return (
    raw.baseUrl === devFakeBaseUrl(port) &&
    (raw.api === undefined || raw.api === "openai-completions") &&
    (raw.auth === undefined || raw.auth === "api-key") &&
    raw.authHeader !== true &&
    (raw.headers === undefined || Object.keys(raw.headers).length === 0) &&
    raw.apiKey === undefined &&
    (raw.models ?? []).every(
      (model) =>
        (model.api === undefined || model.api === "openai-completions") &&
        (model.headers === undefined || Object.keys(model.headers).length === 0),
    )
  );
}
