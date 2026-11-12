/**
 * Media understanding's and image generation's own endpoint and header
 * settings, retired on 2026-11-12 (plan one-provider-connection, phase 5):
 * audio transcription, video description and image generation take a
 * provider's key and endpoint from its connection through the provider access
 * seam, so a configured URL or header is no longer read, and a connection's key
 * never reaches a host the config chose.
 *
 * - `tools.media.<image|audio|video>.baseUrl` and `.headers`, and the same on
 *   each entry of `tools.media.models` and `tools.media.<capability>.models`.
 *   Image description never read them: it runs on a chat model through chat's
 *   own dispatch.
 * - `models.providers.<id>.imageBaseUrl`, a custom connection's second
 *   endpoint for images. A custom connection generates images at its own
 *   endpoint, the connection's.
 *
 * The config schema is strict, so a stored config that still carries one must
 * lose it on load or the runtime would not boot: the boot's legacy migration
 * removes them from `1p.json` (legacy.rules.ts, legacy.migrations.part-3.ts),
 * and a restored archive's `tools` and `models` blocks lose them before the
 * merge (backup/restore-config-merge.ts). No value is copied anywhere and none
 * is logged. Agent files carry neither block. A `$include`d file is not
 * migrated, as with every legacy migration.
 *
 * The names of what was removed are what the re-add notice (phase 2) reads,
 * each under the feature it served.
 */

/** Where what a retired setting held lives now, for the boot's change log. */
export const RETIRED_MEDIA_KEYS_NOTE =
  "media understanding and image generation run on their provider's connection (Providers page)";

/** The retired keys of a media block and of a media model entry. */
export const RETIRED_MEDIA_REQUEST_KEYS = ["baseUrl", "headers"] as const;

/** The retired key of a `models.providers` entry. */
export const RETIRED_PROVIDER_IMAGE_KEY = "imageBaseUrl";

const MEDIA_CAPABILITIES = ["image", "audio", "video"] as const;

/** The feature a retired setting served, as the re-add notice names it. */
export type RetiredMediaFeature = "image-description" | "transcription" | "video-description" | "image-generation";

const FEATURE_OF_CAPABILITY: Record<(typeof MEDIA_CAPABILITIES)[number], RetiredMediaFeature> = {
  image: "image-description",
  audio: "transcription",
  video: "video-description",
};

export type RetiredMediaKey = {
  /** The dotted path, with an entry's place in brackets (`tools.media.audio.models[0].baseUrl`). */
  path: string;
  feature: RetiredMediaFeature;
  /** The block holding the key. */
  holder: Record<string, unknown>;
  key: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function keysIn(
  holder: unknown,
  keys: readonly string[],
  at: string,
  feature: RetiredMediaFeature,
  found: RetiredMediaKey[],
): void {
  if (!isRecord(holder)) {
    return;
  }
  for (const key of keys) {
    if (Object.hasOwn(holder, key)) {
      found.push({ path: `${at}.${key}`, feature, holder, key });
    }
  }
}

function entriesIn(list: unknown, at: string, feature: RetiredMediaFeature, found: RetiredMediaKey[]): void {
  if (!Array.isArray(list)) {
    return;
  }
  list.forEach((entry, index) => keysIn(entry, RETIRED_MEDIA_REQUEST_KEYS, `${at}[${index}]`, feature, found));
}

/** The retired keys under a `tools.media` block. */
function mediaKeysIn(media: unknown, found: RetiredMediaKey[]): void {
  if (!isRecord(media)) {
    return;
  }
  // The shared list serves every capability; transcription is what it most often is.
  entriesIn(media.models, "tools.media.models", "transcription", found);
  for (const capability of MEDIA_CAPABILITIES) {
    const block = media[capability];
    const feature = FEATURE_OF_CAPABILITY[capability];
    keysIn(block, RETIRED_MEDIA_REQUEST_KEYS, `tools.media.${capability}`, feature, found);
    entriesIn(isRecord(block) ? block.models : undefined, `tools.media.${capability}.models`, feature, found);
  }
}

/** The retired keys under a `models.providers` block. */
function providerKeysIn(providers: unknown, found: RetiredMediaKey[]): void {
  if (!isRecord(providers)) {
    return;
  }
  for (const [id, entry] of Object.entries(providers)) {
    keysIn(entry, [RETIRED_PROVIDER_IMAGE_KEY], `models.providers.${id}`, "image-generation", found);
  }
}

/** The top-level config key a retired setting sits under. */
export type RetiredMediaKeyRoot = "tools" | "models";

/** Every retired setting a config root carries; only those under `under` when given. */
export function retiredMediaKeysIn(root: unknown, under?: RetiredMediaKeyRoot): RetiredMediaKey[] {
  if (!isRecord(root)) {
    return [];
  }
  const found: RetiredMediaKey[] = [];
  if (under !== "models" && isRecord(root.tools)) {
    mediaKeysIn(root.tools.media, found);
  }
  if (under !== "tools" && isRecord(root.models)) {
    providerKeysIn(root.models.providers, found);
  }
  return found;
}

/** The retired settings a `tools.media` block carries, by dotted path (the legacy rule's match). */
export function retiredMediaBlockKeys(media: unknown): string[] {
  const found: RetiredMediaKey[] = [];
  mediaKeysIn(media, found);
  return found.map((entry) => entry.path);
}

/** The retired settings a `models.providers` block carries, by dotted path (the legacy rule's match). */
export function retiredProviderImageKeys(providers: unknown): string[] {
  const found: RetiredMediaKey[] = [];
  providerKeysIn(providers, found);
  return found.map((entry) => entry.path);
}

/**
 * Remove the retired settings from a config root in place. Returns the paths
 * removed; empty when there were none, in which case nothing changed.
 */
export function stripRetiredMediaKeys(root: unknown, under?: RetiredMediaKeyRoot): string[] {
  const found = retiredMediaKeysIn(root, under);
  for (const { holder, key } of found) {
    delete holder[key];
  }
  return found.map((entry) => entry.path);
}

/** The retired settings a raw config carries that served `feature`, by path: names only, never a value. */
export function retiredMediaSettingsInConfig(raw: unknown, feature: RetiredMediaFeature): string[] {
  return retiredMediaKeysIn(raw)
    .filter((entry) => entry.feature === feature)
    .map((entry) => entry.path);
}
