import type { PlayerOneConfig } from "../../../config/config.js";
import { listImageGenerationProviders } from "../../../image-generation/provider-registry.js";
import { buildMediaUnderstandingRegistry } from "../../../media-understanding/provider-registry.js";
import { listSpeechProviders } from "../../../tts/provider-registry.js";
import { listBundledWebSearchProvidersForSearch, listWebSearchProviders } from "../../../web-search/runtime.js";
import { normalizeProviderIdForAuth } from "../../model-selection.js";
import type { ProviderAccountTest } from "./contract.js";
import { CORE_ACCOUNT_TESTS } from "./core-tests.js";

/**
 * The provider's own test, found where the provider's own code lives: the core
 * table for a provider with no plugin (`core-tests.ts`), else `testAccount` on
 * the web search, speech, media understanding or image generation provider
 * that speaks to it, from the same lists the runtime reads for that kind. A
 * search or speech provider names the provider it runs on (`connection`); a
 * media or image provider is the provider (`id`). Speech, media and image
 * providers are bundled builders the plugin allowlist does not filter; search
 * providers are plugins it does, so they are read with the compatibility web
 * search itself uses.
 */
export function findProviderOwnTest(provider: string, cfg?: PlayerOneConfig): ProviderAccountTest | undefined {
  const wanted = normalizeProviderIdForAuth(provider);
  const same = (id: string | undefined) => id !== undefined && normalizeProviderIdForAuth(id) === wanted;
  const core = CORE_ACCOUNT_TESTS[wanted];
  if (core) {
    return core;
  }
  // Each kind's own list, cheapest first, read only until one answers. Search providers are found as a search
  // finds them, through web search's own lists (web-search/runtime.ts, the one plumbing allowed to read the
  // bundled search registry), with the bundled allowlist compatibility, so a `plugins.allow` that leaves
  // Brave out hides its test no more than its searches (roll 69 on mai: Brave's Test fell to the address check
  // while Brave searched); a plugin the operator denied or switched off stays out, as it does for a search. The
  // runtime's search list can load plugins, so it is read last.
  const sources: ReadonlyArray<() => Iterable<{ testAccount?: ProviderAccountTest; matches: boolean }>> = [
    () =>
      listBundledWebSearchProvidersForSearch({ config: cfg }).map((search) => ({
        testAccount: search.testAccount,
        matches: same(search.connection),
      })),
    () =>
      listSpeechProviders(cfg).map((speech) => ({ testAccount: speech.testAccount, matches: same(speech.connection) })),
    () =>
      [...buildMediaUnderstandingRegistry(undefined, cfg).values()].map((media) => ({
        testAccount: media.testAccount,
        matches: same(media.id),
      })),
    () =>
      listImageGenerationProviders(cfg).map((image) => ({ testAccount: image.testAccount, matches: same(image.id) })),
    () =>
      listWebSearchProviders({ config: cfg }).map((search) => ({
        testAccount: search.testAccount,
        matches: same(search.connection),
      })),
  ];
  for (const source of sources) {
    for (const entry of source()) {
      if (entry.matches && entry.testAccount) {
        return entry.testAccount;
      }
    }
  }
  return undefined;
}
