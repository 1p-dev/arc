/**
 * Voice's own key and endpoint settings, retired on 2026-11-12 (plan
 * one-provider-connection, phase 6): spoken replies, Discord's voice, Talk and
 * the telephony plugin speak, and the telephony plugin listens, on their
 * provider's connection through the provider access seam, so a key or an
 * endpoint in the config is no longer read. The endpoint goes with the key: a
 * key from a connection must never be sent to a URL the config names.
 *
 * - `messages.tts.<elevenlabs|openai>.apiKey` and `.baseUrl`, the same on
 *   `channels.discord.voice.tts` and on each Discord account's
 *   `voice.tts`, and on the telephony plugin's own
 *   `plugins.entries.voice-call.config.tts`. One schema (`TtsConfigSchema`)
 *   serves all four.
 * - `talk.apiKey`, and `talk.providers.<id>.apiKey` and `.baseUrl`.
 * - `plugins.entries.voice-call.config.streaming.openaiApiKey`, the telephony
 *   plugin's Realtime transcription key.
 *
 * The config schema is strict, so a stored config that still carries one must
 * lose it on load or the runtime would not boot: the boot's legacy migration
 * removes them from `1p.json` (legacy.rules.ts, legacy.migrations.part-3.ts),
 * and a restored archive's blocks lose them before the merge
 * (backup/restore-config-merge.ts). No value is copied anywhere and no value
 * is logged; a Vault item a reference pointed at stays in the Vault. Agent
 * files carry none of these blocks. A `$include`d file is not migrated, as
 * with every legacy migration.
 *
 * The names of what was removed are what the re-add notice (phase 2) reads,
 * each under the feature it served.
 */

/** Where what a retired setting held lives now, for the boot's change log. */
export const RETIRED_VOICE_KEYS_NOTE = "voice runs on its provider's connection (Providers page)";

/** The speech providers whose own block in a speech config held a key and an endpoint. */
const SPEECH_KEY_PROVIDERS = ["elevenlabs", "openai"] as const;

/** The retired keys of a speech config's provider block, and of a Talk provider entry. */
export const RETIRED_SPEECH_KEYS = ["apiKey", "baseUrl"] as const;

/** The feature a retired setting served, as the re-add notice names it. */
export type RetiredVoiceFeature = "speech" | "realtime-transcription";

export type RetiredVoiceKey = {
  /** The dotted path (`channels.discord.accounts.work.voice.tts.openai.apiKey`). */
  path: string;
  feature: RetiredVoiceFeature;
  /** The block holding the key. */
  holder: Record<string, unknown>;
  key: string;
};

/** The top-level config key a retired setting sits under. */
export type RetiredVoiceKeyRoot = "messages" | "channels" | "talk" | "plugins";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function keysIn(
  holder: unknown,
  keys: readonly string[],
  at: string,
  feature: RetiredVoiceFeature,
  found: RetiredVoiceKey[],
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

/** The retired keys of a speech config (`messages.tts` and the blocks that share its schema). */
function speechKeysIn(tts: unknown, at: string, found: RetiredVoiceKey[]): void {
  if (!isRecord(tts)) {
    return;
  }
  for (const provider of SPEECH_KEY_PROVIDERS) {
    keysIn(tts[provider], RETIRED_SPEECH_KEYS, `${at}.${provider}`, "speech", found);
  }
}

function discordKeysIn(channels: unknown, found: RetiredVoiceKey[]): void {
  const discord = isRecord(channels) ? channels.discord : undefined;
  if (!isRecord(discord)) {
    return;
  }
  if (isRecord(discord.voice)) {
    speechKeysIn(discord.voice.tts, "channels.discord.voice.tts", found);
  }
  if (isRecord(discord.accounts)) {
    for (const [id, account] of Object.entries(discord.accounts)) {
      if (isRecord(account) && isRecord(account.voice)) {
        speechKeysIn(account.voice.tts, `channels.discord.accounts.${id}.voice.tts`, found);
      }
    }
  }
}

function talkKeysIn(talk: unknown, found: RetiredVoiceKey[]): void {
  if (!isRecord(talk)) {
    return;
  }
  keysIn(talk, ["apiKey"], "talk", "speech", found);
  if (isRecord(talk.providers)) {
    for (const [id, entry] of Object.entries(talk.providers)) {
      keysIn(entry, RETIRED_SPEECH_KEYS, `talk.providers.${id}`, "speech", found);
    }
  }
}

function telephonyKeysIn(plugins: unknown, found: RetiredVoiceKey[]): void {
  const entries = isRecord(plugins) ? plugins.entries : undefined;
  const entry = isRecord(entries) ? entries["voice-call"] : undefined;
  const config = isRecord(entry) ? entry.config : undefined;
  if (!isRecord(config)) {
    return;
  }
  const at = "plugins.entries.voice-call.config";
  speechKeysIn(config.tts, `${at}.tts`, found);
  keysIn(config.streaming, ["openaiApiKey"], `${at}.streaming`, "realtime-transcription", found);
}

/** Every retired setting a config root carries; only those under `under` when given. */
export function retiredVoiceKeysIn(root: unknown, under?: RetiredVoiceKeyRoot): RetiredVoiceKey[] {
  if (!isRecord(root)) {
    return [];
  }
  const found: RetiredVoiceKey[] = [];
  if (!under || under === "messages") {
    speechKeysIn(isRecord(root.messages) ? root.messages.tts : undefined, "messages.tts", found);
  }
  if (!under || under === "channels") {
    discordKeysIn(root.channels, found);
  }
  if (!under || under === "talk") {
    talkKeysIn(root.talk, found);
  }
  if (!under || under === "plugins") {
    telephonyKeysIn(root.plugins, found);
  }
  return found;
}

/** The retired settings under one top-level block, by dotted path (a legacy rule's match). */
export function retiredVoiceKeyPathsUnder(root: RetiredVoiceKeyRoot, value: unknown): string[] {
  return retiredVoiceKeysIn({ [root]: value }, root).map((entry) => entry.path);
}

/**
 * Remove the retired settings from a config root in place. Returns the paths
 * removed; empty when there were none, in which case nothing changed.
 */
export function stripRetiredVoiceKeys(root: unknown, under?: RetiredVoiceKeyRoot): string[] {
  const found = retiredVoiceKeysIn(root, under);
  for (const { holder, key } of found) {
    delete holder[key];
  }
  return found.map((entry) => entry.path);
}

/** The retired settings a raw config carries that served `feature`, by path: names only, never a value. */
export function retiredVoiceSettingsInConfig(raw: unknown, feature: RetiredVoiceFeature): string[] {
  return retiredVoiceKeysIn(raw)
    .filter((entry) => entry.feature === feature)
    .map((entry) => entry.path);
}
