import { findVaultReferenceTokens } from "./agent-exec-use.js";

/**
 * The Vault items a coding harness reads as files, named when it is started
 * (`teammate` start with `harness`, `keys`) and kept on its session.
 *
 * A reference is an item id and a name for the environment variable that will
 * hold the path of the item's file: never the value, which the starter never
 * holds and the session never records. The harness is granted the items
 * (`harness` recipient, `access: "file"`); the list is what narrows delivery to
 * the items this one worker was started for.
 */
export type HarnessKeyRef = {
  itemId: string;
  /** The environment variable whose value is the file's path, derived from the item's name. */
  env: string;
  /** The item's name, cut to a plain short line, for the harness's first prompt. */
  label: string;
};

/** The most keys one harness is started with: the launcher's own cap is 32, and a worker needs few. */
export const MAX_HARNESS_KEYS = 8;

export const HARNESS_KEY_ENV_PREFIX = "P1_KEY_FILE_";

const MAX_LABEL = 60;
const MAX_ENV_STEM = 40;

export type ParsedHarnessKeys = { ok: true; itemIds: string[] } | { ok: false; error: string };

/**
 * The item ids in a `keys` list: each entry exactly one Vault reference
 * (`vault:{id}`), nothing around it. A value-shaped string, a path or a
 * sentence is refused rather than guessed at, since the next step hands the id
 * to the Vault. Repeats count once.
 */
export function parseHarnessKeyRefs(value: unknown): ParsedHarnessKeys {
  if (!Array.isArray(value)) {
    return { ok: false, error: "keys is a list of Vault references, each written vault:{id}." };
  }
  if (value.length > MAX_HARNESS_KEYS) {
    return {
      ok: false,
      error: `keys holds at most ${MAX_HARNESS_KEYS} items: a worker is started with what it needs.`,
    };
  }
  const itemIds: string[] = [];
  for (const entry of value) {
    const text = typeof entry === "string" ? entry.trim() : "";
    const tokens = text ? findVaultReferenceTokens(text) : [];
    if (tokens.length !== 1 || tokens[0]?.token !== text) {
      return { ok: false, error: "keys holds Vault references only, each written vault:{id}, as the Vault gave it." };
    }
    if (!itemIds.includes(tokens[0].itemId)) {
      itemIds.push(tokens[0].itemId);
    }
  }
  return { ok: true, itemIds };
}

/** An item's name as a plain short line: letters, digits and light punctuation. */
export function harnessKeyLabel(title: string): string {
  return title
    .replace(/[^\p{L}\p{N} _.,()/-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_LABEL);
}

/**
 * The variable for each item, from its name (`P1_KEY_FILE_DEPLOY_TOKEN`), made
 * by the gateway and never chosen by a model. Two items that would share a name
 * get a number. The names pass the launcher's own pattern.
 */
export function assignHarnessKeyEnvNames(items: ReadonlyArray<{ itemId: string; title: string }>): HarnessKeyRef[] {
  const taken = new Set<string>();
  return items.map(({ itemId, title }) => {
    const stem =
      HARNESS_KEY_ENV_PREFIX +
      (title
        .toUpperCase()
        .replace(/[^A-Z0-9]+/gu, "_")
        .replace(/^_+|_+$/gu, "")
        .slice(0, MAX_ENV_STEM) || "ITEM");
    let env = stem;
    for (let n = 2; taken.has(env); n += 1) {
      env = `${stem}_${n}`;
    }
    taken.add(env);
    return { itemId, env, label: harnessKeyLabel(title) || "a key" };
  });
}

/** The refs as a session row holds them, or none when the row has no valid list. */
export function readHarnessKeyRefs(value: unknown): HarnessKeyRef[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry): HarnessKeyRef[] => {
    const candidate = entry as Partial<HarnessKeyRef> | null;
    return typeof candidate?.itemId === "string" &&
      candidate.itemId &&
      typeof candidate.env === "string" &&
      /^P1_KEY_FILE_[A-Z0-9_]+$/u.test(candidate.env)
      ? [
          {
            itemId: candidate.itemId,
            env: candidate.env,
            label: (typeof candidate.label === "string" && harnessKeyLabel(candidate.label)) || "a key",
          },
        ]
      : [];
  });
}
