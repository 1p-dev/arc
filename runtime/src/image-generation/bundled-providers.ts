// THE single, isolated place that lists the image-generation adapters shipped
// with the runtime. The image-generation provider registry registers these as
// BUILT-INS, so they are available regardless of whether the provider's plugin
// extension is loaded at runtime -- mirroring how speech
// (src/tts/provider-registry.ts) and media understanding register their bundled
// adapters. (In the v2 model system the provider extensions are no longer loaded
// just to serve chat dispatch, so their image-gen adapters would otherwise never
// register -- see the catalogue/registration notes in planning/.)
//
// To add an image-generation provider: import its build function and add it to
// the array below. That is the only edit needed here. The adapter itself lives
// in extensions/<provider>/image-generation-provider.ts (credentials resolved at
// call time), and its selectable model rows live in the curated catalogue
// (src/catalog/curated-models.ts, tagged `image: "native"`).
//
// Built-ins are additive: the registry registers them first, then still applies
// plugin / active-registry providers on top (which override a built-in sharing
// the same id), so custom / OpenAI-compatible providers keep working.

import { buildFalImageGenerationProvider } from "../../extensions/fal/image-generation-provider.js";
import { buildGoogleImageGenerationProvider } from "../../extensions/google/image-generation-provider.js";
import { buildOpenAICodexImageGenerationProvider } from "../../extensions/openai-codex/codex-image-generation-provider.js";
import { buildOpenAIImageGenerationProvider } from "../../extensions/openai/image-generation-provider.js";
import { buildOpenRouterImageGenerationProvider } from "../../extensions/openrouter/image-generation-provider.js";
import { buildXaiImageGenerationProvider } from "../../extensions/xai/image-generation-provider.js";
import { isTestHarnessProviderEnabled } from "../agents/test-harness/catalog.js";
import { buildTestHarnessImageGenerationProvider } from "../agents/test-harness/image-generation.js";
import type { ImageGenerationProviderPlugin } from "../plugins/types.js";

export const BUNDLED_IMAGE_GENERATION_PROVIDER_BUILDERS = [
  buildFalImageGenerationProvider,
  buildGoogleImageGenerationProvider,
  buildOpenAIImageGenerationProvider,
  // Same OpenAI account, different money: `openai` bills API credits, this one
  // spends the connected ChatGPT plan's Codex allowance via the OAuth credential
  // the chat provider already holds. Registering it makes the ChatGPT provider
  // itself image-capable rather than adding a separate thing to connect.
  buildOpenAICodexImageGenerationProvider,
  // Aggregator/already-connectable providers: xai (Grok image, OpenAI-Images
  // compatible) and openrouter (chat-modality image gen, fronts many backends).
  buildOpenRouterImageGenerationProvider,
  buildXaiImageGenerationProvider,
] as const satisfies readonly (() => ImageGenerationProviderPlugin)[];

/**
 * Adapters that exist only while their gate is on, read at call time: the test
 * harness's avatar model, `player-one-test-harness/avatar-image`, while
 * PLAYER_ONE_TEST_HARNESS_PROVIDER=1 (the gate its chat models share).
 */
export function gatedImageGenerationProviders(): ImageGenerationProviderPlugin[] {
  return isTestHarnessProviderEnabled() ? [buildTestHarnessImageGenerationProvider()] : [];
}
