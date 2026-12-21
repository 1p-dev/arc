import { DEV_FAKE_PROVIDER_ID, isFixtureProvider, TEST_HARNESS_PROVIDER_ID } from "../canon/fixture-providers.js";
import { isDevFakeProviderEnabled } from "../dev-fake/gate.js";
import { isTestHarnessProviderEnabled } from "./test-harness/catalog.js";

/**
 * Whether an account pool's payer fence passes over this provider: true only for a fixture provider
 * (`canon/fixture-providers.ts`) that is switched on in this process.
 *
 * A fixture provider stores no account and bills nothing, so no pool can list one, and the fence (which keeps a turn
 * to the accounts of its pool) would refuse it in every fenced pool even when it was chosen on purpose, as a pin. In a
 * fenced pool it is therefore treated as it is in an unfenced one, at every layer that applies the fence: pin
 * admission, the fallback walk, the run's account pick, key resolution, rotation and compaction. Nothing else changes:
 * it is still kept out of automatic use (`providerRoutability`), and a stored credential under its id is still read
 * only through the pool's own order, so the exemption reaches only the keyless loopback path.
 *
 * The switch is required as well as the id because `models.providers` accepts any key: an operator's own config could
 * name a provider with a fixture id while the fixture is off. With the switch off, such a provider is fenced like any
 * real one.
 */
export function fixtureProviderPassesPoolFence(
  provider: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!provider || !isFixtureProvider(provider)) {
    return false;
  }
  const id = provider.trim().toLowerCase();
  if (id === DEV_FAKE_PROVIDER_ID) {
    return isDevFakeProviderEnabled(env);
  }
  if (id === TEST_HARNESS_PROVIDER_ID) {
    return isTestHarnessProviderEnabled(env);
  }
  return false;
}
