import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { curatedProviderIds } from "../../catalog/curated-models.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { clearPluginManifestRegistryCache } from "../../plugins/manifest-registry.js";
// Importing the module wires the resolver that reads the real extension manifests.
import { clearActiveProviderManifestsCacheForTests, isProviderExtensionInstalled } from "../../plugins/providers.js";
import { isCredentialExtensionInstalled, keyNeverUsedReason } from "./extension-ready.js";
import type { AuthProfileCredential } from "./types.js";

// An API key that reads as not installed leaves every account order, so a provider added to the catalogue without an
// extension that takes a key, or an entry among the runtime's own providers, would have a key saved for it refused.

/** Providers whose add-on this copy of the repository does not carry: no key of theirs can read as installed. */
const NOT_IN_THIS_COPY = new Set(["player-one-provider"]);

/** Providers a person signs in to: they take no API key. */
const SIGN_IN_ONLY = new Set(["openai-codex"]);

describe("an API key of each provider in the catalogue, against the bundled extensions", () => {
  beforeAll(() => {
    setRuntimeConfigSnapshot({ plugins: { enabled: true } });
    clearPluginManifestRegistryCache();
    clearActiveProviderManifestsCacheForTests();
  });

  afterAll(() => {
    clearRuntimeConfigSnapshot();
    clearPluginManifestRegistryCache();
    clearActiveProviderManifestsCacheForTests();
  });

  it("reads as installed, apart from sign-in-only providers and those that never use a key", () => {
    // The manifests are the repository's own, not a stub that answers yes.
    expect(isProviderExtensionInstalled("anthropic", "api_key")).toBe(true);
    expect(isProviderExtensionInstalled("no-such-provider", "api_key")).toBe(false);

    const missing = curatedProviderIds().filter((provider) => {
      const key = { type: "api_key", provider, key: "sample-key" } as AuthProfileCredential; // secret-scan-ok: inert
      return !isCredentialExtensionInstalled(key);
    });
    const unexplained = missing.filter(
      (provider) => !SIGN_IN_ONLY.has(provider) && !NOT_IN_THIS_COPY.has(provider) && !keyNeverUsedReason(provider),
    );
    expect(unexplained).toEqual([]);
    expect(missing).toContain("anthropic-vertex");
  });
});
