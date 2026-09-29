import { modelKey } from "./model-key.js";
import { normalizeProviderId } from "./provider-id.js";

/** The model id half of a cache key: everything after the first slash, or the whole key when it names no provider. */
function modelIdOfKey(key: string): string {
  const slash = key.indexOf("/");
  return slash > 0 ? key.slice(slash + 1) : key;
}

/**
 * Context windows by model identity, provider plus id (#589).
 *
 * The same id is served by several providers, and a good number of those ids
 * have a different window on each (on 2026-09-29, 15 of them: `gpt-6-sol` is
 * 128k on Copilot, 872k on Codex and 1.05M on OpenAI). A window is therefore
 * stored under `contextWindowCacheKey(provider, id)`, and whichever provider is
 * written last can no longer answer for the others. A key with no slash names
 * no provider; discovery and config always know the provider, so only a
 * hand-written entry has that shape.
 *
 * It indexes its keys by model id as they are written, so a lookup that has
 * only the id can see every provider that knows it.
 */
class ContextWindowCache extends Map<string, number> {
  private readonly keysByModelId = new Map<string, Set<string>>();

  override set(key: string, value: number): this {
    super.set(key, value);
    const modelId = modelIdOfKey(key);
    let keys = this.keysByModelId.get(modelId);
    if (!keys) {
      keys = new Set();
      this.keysByModelId.set(modelId, keys);
    }
    keys.add(key);
    return this;
  }

  override delete(key: string): boolean {
    const modelId = modelIdOfKey(key);
    const keys = this.keysByModelId.get(modelId);
    keys?.delete(key);
    if (keys?.size === 0) {
      this.keysByModelId.delete(modelId);
    }
    return super.delete(key);
  }

  override clear(): void {
    this.keysByModelId.clear();
    super.clear();
  }

  /**
   * The window every provider that knows `modelId` gives it, or undefined when
   * none knows it or they disagree: any one of several different windows would
   * be another provider's.
   */
  windowForModelId(modelId: string): number | undefined {
    const keys = this.keysByModelId.get(modelId);
    if (!keys) {
      return undefined;
    }
    const windows = new Set<number>();
    for (const key of keys) {
      const window = super.get(key);
      if (window !== undefined) {
        windows.add(window);
      }
    }
    return windows.size === 1 ? windows.values().next().value : undefined;
  }
}

// Never constructed with entries: Map's constructor would call set() before the index exists.
export const MODEL_CONTEXT_TOKEN_CACHE = new ContextWindowCache();

/** The cache key for a provider's model: the model identity `modelKey` spells, over the canonical provider id. */
export function contextWindowCacheKey(provider: string, modelId: string): string {
  return modelKey(normalizeProviderId(provider), modelId);
}

/**
 * The cached window for a model. With a provider, that provider's window and
 * no other. With only the id, the window the providers that know the id agree
 * on (in practice, the one provider that knows it), else undefined.
 */
export function lookupCachedContextTokens(
  provider: string | undefined,
  modelId: string | undefined,
): number | undefined {
  const id = modelId?.trim();
  if (!id) {
    return undefined;
  }
  const providerId = provider?.trim();
  return providerId
    ? MODEL_CONTEXT_TOKEN_CACHE.get(contextWindowCacheKey(providerId, id))
    : MODEL_CONTEXT_TOKEN_CACHE.windowForModelId(id);
}
