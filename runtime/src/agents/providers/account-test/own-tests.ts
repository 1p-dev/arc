import type { PlayerOneConfig } from "../../../config/config.js";
import { listImageGenerationProviders } from "../../../image-generation/provider-registry.js";
import { buildMediaUnderstandingRegistry } from "../../../media-understanding/provider-registry.js";
import { resolveRuntimeWebSearchProviders } from "../../../plugins/web-search-providers.runtime.js";
import { listSpeechProviders } from "../../../tts/provider-registry.js";
import { normalizeProviderIdForAuth } from "../../model-selection.js";
import type { ProviderAccountTest } from "./contract.js";
import { CORE_ACCOUNT_TESTS } from "./core-tests.js";

/**
 * The provider's own test, found where the provider's own code lives: the core
 * table for a provider with no plugin (`core-tests.ts`), else `testAccount` on
 * the web search, speech, media understanding or image generation provider
 * that speaks to it. A search or speech provider names the provider it runs on
 * (`connection`); a media or image provider is the provider (`id`).
 */
export function findProviderOwnTest(provider: string, cfg?: PlayerOneConfig): ProviderAccountTest | undefined {
  const wanted = normalizeProviderIdForAuth(provider);
  const same = (id: string | undefined) => id !== undefined && normalizeProviderIdForAuth(id) === wanted;
  const core = CORE_ACCOUNT_TESTS[wanted];
  if (core) {
    return core;
  }
  for (const search of resolveRuntimeWebSearchProviders({ config: cfg })) {
    if (same(search.connection) && search.testAccount) {
      return search.testAccount;
    }
  }
  for (const speech of listSpeechProviders(cfg)) {
    if (same(speech.connection) && speech.testAccount) {
      return speech.testAccount;
    }
  }
  for (const media of buildMediaUnderstandingRegistry(undefined, cfg).values()) {
    if (same(media.id) && media.testAccount) {
      return media.testAccount;
    }
  }
  for (const image of listImageGenerationProviders(cfg)) {
    if (same(image.id) && image.testAccount) {
      return image.testAccount;
    }
  }
  return undefined;
}
