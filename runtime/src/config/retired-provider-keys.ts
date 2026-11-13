/**
 * The last settings that held a provider's key, an endpoint or a provider
 * choice of their own, retired on 2026-11-13 (plan one-provider-connection,
 * phase 7). Chat's dispatch reads a provider's connection and nothing else,
 * and the parts below take theirs from the provider access seam, so none of
 * these is read any more:
 *
 * - `models.providers.<id>.apiKey`, chat's inline key (operator, 2026-11-12: a
 *   provider key in the environment is never used to call a provider, and
 *   neither is an inline key in the config). A custom endpoint's key is its
 *   connection's, made on the Providers page.
 * - `plugins.entries.memory-lancedb.config.embedding.apiKey` and `.baseUrl`:
 *   the LanceDB memory embeds on the OpenAI connection.
 * - `plugins.entries.llm-task.config.defaultProvider`, `.defaultModel` and
 *   `.defaultAuthProfileId`: the tool runs on the agent's default model, or the
 *   one a call names.
 * - `skills.entries.sag` and `skills.entries.openai-whisper-api`, whose skills
 *   are retired: speech runs on `audio_say`, and a recording is transcribed by
 *   the gateway on the provider's connection.
 * - A header of a `models.providers` entry, or of one of its models, whose name
 *   names a credential (`api-key`, `Authorization`, `x-api-key`; retired
 *   2026-11-13): the same key by another road. The CLI's custom endpoint
 *   onboarding wrote an Azure endpoint's key as `headers["api-key"]`. The key
 *   is the connection's, sent at dispatch in the header the endpoint names
 *   (agents/endpoint-key-header.ts). Other headers are behaviour and stay.
 *
 * The config schema is strict, so a stored config that still carries one must
 * lose it on load or the runtime would not boot: the boot's legacy migration
 * removes them from `1p.json` (legacy.rules.ts, legacy.migrations.part-3.ts),
 * and a restored archive's blocks lose them before the merge
 * (backup/restore-config-merge.ts). No value is copied anywhere and none is
 * logged; a Vault item a reference pointed at stays in the Vault. Agent files
 * carry none of these blocks. A `$include`d file is not migrated, as with
 * every legacy migration.
 *
 * The names of what was removed are what the re-add notice (phase 2) reads,
 * each under the feature it served.
 */

import { isCredentialKey } from "../agents/providers/schema.js";

/** Where what a retired setting held lives now, for the boot's change log. */
export const RETIRED_PROVIDER_KEYS_NOTE =
  "every part runs on its provider's connection (Providers page); a key in the config is not used";

/** The feature a retired setting served, as the re-add notice names it. */
export type RetiredProviderFeature = "chat" | "embedding" | "speech" | "transcription";

/** The retired key of a `models.providers` entry. */
export const RETIRED_PROVIDER_INLINE_KEY = "apiKey";

/**
 * Whether a provider's (or a model's) config header is a retired key: its name
 * names a credential, by the runtime's one definition of one.
 */
export function isRetiredProviderHeader(name: string): boolean {
  return isCredentialKey(name);
}

/** The LanceDB memory plugin's retired embedding keys. */
export const RETIRED_LANCEDB_EMBEDDING_KEYS = ["apiKey", "baseUrl"] as const;

/** The LLM task plugin's retired default keys. */
export const RETIRED_LLM_TASK_KEYS = ["defaultProvider", "defaultModel", "defaultAuthProfileId"] as const;

/** The retired skills' entries, with the feature each served. */
export const RETIRED_SKILL_ENTRIES: Readonly<Record<string, RetiredProviderFeature>> = {
  sag: "speech",
  "openai-whisper-api": "transcription",
};

export type RetiredProviderKey = {
  /** The dotted path (`models.providers.litellm.apiKey`). */
  path: string;
  feature: RetiredProviderFeature;
  /** The block holding the key. */
  holder: Record<string, unknown>;
  key: string;
};

/** The top-level config key a retired setting sits under. */
export type RetiredProviderKeyRoot = "models" | "plugins" | "skills";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function keysIn(
  holder: unknown,
  keys: readonly string[],
  at: string,
  feature: RetiredProviderFeature,
  found: RetiredProviderKey[],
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

function headerKeysIn(holder: unknown, at: string, found: RetiredProviderKey[]): void {
  const headers = isRecord(holder) ? holder.headers : undefined;
  if (!isRecord(headers)) {
    return;
  }
  keysIn(headers, Object.keys(headers).filter(isRetiredProviderHeader), `${at}.headers`, "chat", found);
}

function modelsKeysIn(models: unknown, found: RetiredProviderKey[]): void {
  const providers = isRecord(models) ? models.providers : undefined;
  if (!isRecord(providers)) {
    return;
  }
  for (const [id, entry] of Object.entries(providers)) {
    keysIn(entry, [RETIRED_PROVIDER_INLINE_KEY], `models.providers.${id}`, "chat", found);
    headerKeysIn(entry, `models.providers.${id}`, found);
    const rows = isRecord(entry) ? entry.models : undefined;
    if (Array.isArray(rows)) {
      rows.forEach((row, index) => headerKeysIn(row, `models.providers.${id}.models[${index}]`, found));
    }
  }
}

function pluginsKeysIn(plugins: unknown, found: RetiredProviderKey[]): void {
  const entries = isRecord(plugins) ? plugins.entries : undefined;
  if (!isRecord(entries)) {
    return;
  }
  const lancedb = isRecord(entries["memory-lancedb"]) ? entries["memory-lancedb"].config : undefined;
  keysIn(
    isRecord(lancedb) ? lancedb.embedding : undefined,
    RETIRED_LANCEDB_EMBEDDING_KEYS,
    "plugins.entries.memory-lancedb.config.embedding",
    "embedding",
    found,
  );
  const llmTask = isRecord(entries["llm-task"]) ? entries["llm-task"].config : undefined;
  keysIn(llmTask, RETIRED_LLM_TASK_KEYS, "plugins.entries.llm-task.config", "chat", found);
}

function skillsKeysIn(skills: unknown, found: RetiredProviderKey[]): void {
  const entries = isRecord(skills) ? skills.entries : undefined;
  if (!isRecord(entries)) {
    return;
  }
  for (const [skill, feature] of Object.entries(RETIRED_SKILL_ENTRIES)) {
    if (Object.hasOwn(entries, skill)) {
      found.push({ path: `skills.entries.${skill}`, feature, holder: entries, key: skill });
    }
  }
}

/** Every retired setting a config root carries; only those under `under` when given. */
export function retiredProviderKeysIn(root: unknown, under?: RetiredProviderKeyRoot): RetiredProviderKey[] {
  if (!isRecord(root)) {
    return [];
  }
  const found: RetiredProviderKey[] = [];
  if (!under || under === "models") {
    modelsKeysIn(root.models, found);
  }
  if (!under || under === "plugins") {
    pluginsKeysIn(root.plugins, found);
  }
  if (!under || under === "skills") {
    skillsKeysIn(root.skills, found);
  }
  return found;
}

/** The retired settings under one root's block, by dotted path (a legacy rule's match). */
export function retiredProviderKeyPathsUnder(under: RetiredProviderKeyRoot, block: unknown): string[] {
  return retiredProviderKeysIn({ [under]: block }, under).map((entry) => entry.path);
}

/**
 * Remove the retired settings from a config root in place. Returns the paths
 * removed; empty when there were none, in which case nothing changed.
 */
export function stripRetiredProviderKeys(root: unknown, under?: RetiredProviderKeyRoot): string[] {
  const found = retiredProviderKeysIn(root, under);
  for (const { holder, key } of found) {
    delete holder[key];
  }
  return found.map((entry) => entry.path);
}

/** The retired settings a raw config carries that served `feature`, by path: names only, never a value. */
export function retiredProviderKeySettingsInConfig(raw: unknown, feature: RetiredProviderFeature): string[] {
  return retiredProviderKeysIn(raw)
    .filter((entry) => entry.feature === feature)
    .map((entry) => entry.path);
}
