/**
 * The one-pick model settings, retired in 4.0.29 (routable model lists plan,
 * phase 8, the sweep): each kind chooses from its own list in the routing
 * store, through the kind resolver, so a setting that named one model for a
 * kind is no longer read.
 *
 * - `agents.defaults.judgementModel`, the decision model (Decision Models).
 * - `agents.defaults.pdfModel`, the PDF tool's model and fallbacks (Image
 *   Models, Vision, the Reading PDFs list).
 *
 * Unlike the key and endpoint settings retired before them, these held a
 * choice the operator made, so the value is carried: the boot seed
 * (gateway/kind-lists-seed.ts) reads it from the config as stored, before the
 * legacy migration runs, and puts it first in its kind's list once. Then the
 * boot's legacy migration removes the key from `1p.json` (legacy.rules.ts,
 * legacy.migrations.part-3.ts). A restored archive from before 4.0.29 keeps
 * the keys through the merge (backup/restore-config-merge.ts): the config
 * accepts them on load, and the boot that finishes the restore carries and
 * removes them in the same way. Agent files carry neither key. No value is
 * logged.
 *
 * The other one-pick settings stay for now, each still read or written by a
 * path the guard test names: `agents.defaults.imageModel` (the image and PDF
 * tools hand their list's chain to the image walk through it in memory, and the
 * CLI's image commands write it), `agents.defaults.imageGenerationModel`
 * (fal's onboarding writes it as its way to put fal first), `tools.web.search.provider`
 * (it decides whether a custom plugin's search provider is loaded) and
 * `messages.tts.provider` (one speech schema serves four places).
 */

import type { AgentModelConfig } from "./types.agents-shared.js";

/** Where what a retired setting held lives now, for the boot's change log. */
export const RETIRED_ONE_PICK_KEYS_NOTE = "its value was read into the kind's list, chosen on its model page";

/** The retired keys under `agents.defaults`. */
export const RETIRED_ONE_PICK_DEFAULTS_KEYS = ["judgementModel", "pdfModel"] as const;
export type RetiredOnePickDefaultsKey = (typeof RETIRED_ONE_PICK_DEFAULTS_KEYS)[number];

/** The dotted path of each retired key, as the re-add record and the change log name it. */
export const RETIRED_ONE_PICK_KEY_PATHS: readonly string[] = RETIRED_ONE_PICK_DEFAULTS_KEYS.map(
  (key) => `agents.defaults.${key}`,
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function defaultsOf(root: unknown): Record<string, unknown> | undefined {
  const agents = isRecord(root) ? root.agents : undefined;
  const defaults = isRecord(agents) ? agents.defaults : undefined;
  return isRecord(defaults) ? defaults : undefined;
}

/** The retired keys an `agents.defaults` block carries, by name. */
export function retiredOnePickKeysIn(defaults: unknown): RetiredOnePickDefaultsKey[] {
  return isRecord(defaults) ? RETIRED_ONE_PICK_DEFAULTS_KEYS.filter((key) => Object.hasOwn(defaults, key)) : [];
}

/** Remove the retired keys from an `agents.defaults` block in place. Returns the keys removed. */
export function stripRetiredOnePickKeys(defaults: unknown): RetiredOnePickDefaultsKey[] {
  const found = retiredOnePickKeysIn(defaults);
  if (isRecord(defaults)) {
    for (const key of found) {
      delete defaults[key];
    }
  }
  return found;
}

/** What the retired settings held, read from a config as stored, in the shapes the schema took. */
export type RetiredOnePicks = {
  judgementModel?: string;
  pdfModel?: AgentModelConfig;
};

/** A model setting as the schema took it: `provider/model`, or `{ primary, fallbacks }`. Anything else is no pick. */
function modelSettingOf(value: unknown): AgentModelConfig | undefined {
  if (typeof value === "string") {
    return value.trim() ? value : undefined;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const primary = typeof value.primary === "string" ? value.primary : undefined;
  const fallbacks = Array.isArray(value.fallbacks)
    ? value.fallbacks.filter((entry): entry is string => typeof entry === "string")
    : undefined;
  return primary || (fallbacks && fallbacks.length > 0)
    ? { ...(primary ? { primary } : {}), ...(fallbacks ? { fallbacks } : {}) }
    : undefined;
}

/**
 * The values the retired settings hold in a config root (`1p.json` as stored,
 * before the legacy migration, or a config an older build loaded). Read only
 * by the boot seed, which carries each into its kind's list once.
 */
export function retiredOnePicksOf(root: unknown): RetiredOnePicks {
  const defaults = defaultsOf(root);
  const judgementModel = typeof defaults?.judgementModel === "string" ? defaults.judgementModel : undefined;
  const pdfModel = modelSettingOf(defaults?.pdfModel);
  return {
    ...(judgementModel?.trim() ? { judgementModel } : {}),
    ...(pdfModel ? { pdfModel } : {}),
  };
}
