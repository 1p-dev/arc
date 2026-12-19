/**
 * The grammar of a routing chain entry, UI copy.
 *
 * A chain entry is the string written into a model chain (the default models
 * list, a rule's chain, the agent page's chain, a per-chat route):
 * `provider/model[@profile][ [level,harness=<id>] ]`.
 *
 * The trailing bracketed token carries the optional thinking level and/or
 * optional `harness=<id>` preference that belong to THAT entry and follow it
 * through fallback and editing. No thinking token (or `[default]`) means the
 * defaults ladder decides. No `harness=` token (or `[harness=auto]`) means
 * Auto. Neither `default` nor `auto` is ever written by `formatChainEntry`.
 *
 * A model name may itself end in a non-attribute variant bracket
 * (`provider/model[1m][high,harness=claude]`); attributes are always the LAST
 * bracket, and two attribute brackets in a row (`model[high][harness=claude]`)
 * are refused.
 *
 * The owner of this rule is the runtime's `runtime/src/canon/chain-entry.ts`,
 * which the router and the write boundary read. This file cannot import it
 * across the wire, so it is a copy, and the runtime pins the two together in
 * `canon/chain-entry.ui-parity.test.ts`: change one, change both, or the
 * editor shows one thing and the runner dispatches another.
 */

/** Every level a chain entry may name, in the catalogue's order, `adaptive` last. */
export const CHAIN_ENTRY_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "adaptive",
] as const;

export type ChainEntryThinkingLevel = (typeof CHAIN_ENTRY_THINKING_LEVELS)[number];

/** The token that means "no level of its own"; accepted on input, never written. */
export const CHAIN_ENTRY_DEFAULT_TOKEN = "default";

/** Native Arc harness identifier used beside external built-in harness ids. */
export const CHAIN_ENTRY_NATIVE_HARNESS = "arc" as const;

/** Every harness a chain entry may prefer: native `"arc"` plus every canonical external harness id. */
export const CHAIN_ENTRY_HARNESSES = [
  CHAIN_ENTRY_NATIVE_HARNESS,
  "claude",
  "codex",
  "kimi",
  "opencode",
  "copilot",
  "antigravity",
] as const;

export type ChainEntryHarness = (typeof CHAIN_ENTRY_HARNESSES)[number];

/** The harness token that means Auto (no preference); accepted on input, never written. */
export const CHAIN_ENTRY_AUTO_HARNESS_TOKEN = "auto" as const;

export type ParsedChainEntry = {
  /** The entry with its bracket suffix removed: `provider/model`, or `provider/model@profile`. */
  ref: string;
  /** The level the entry names, when it names a known one. */
  thinking?: ChainEntryThinkingLevel;
  /** The harness preference the entry names (`"arc"` or a built-in harness id), when present and not `auto`. Absent means Auto. */
  harness?: ChainEntryHarness;
  /**
   * Any invalid/unparseable bracket token (bad thinking level, bad harness,
   * unknown key, duplicate or empty attribute), as written. Always populated
   * for malformed brackets so every reader drops the entry fail-closed while
   * `ref` stays available to reporters; a writer must refuse the entry.
   */
  invalidThinking?: string;
  /**
   * When the bracket error is a malformed, unknown, empty, or duplicate
   * `harness` preference (or unknown `key=value` option), names the offending
   * token for plain diagnostics. Whenever `invalidHarness` is set,
   * `invalidThinking` is also set so existing readers drop it fail-closed.
   */
  invalidHarness?: string;
};

const TRAILING_LEVEL = /^([\s\S]*?)\s*\[([^[\]]*)\]$/;

/**
 * True when the text inside `[...]` is a chain-entry attribute block (one or
 * more comma-separated thinking levels, `default`, or `key=value` entries).
 * Used to refuse split attribute brackets such as `p/m[high][harness=claude]`
 * without breaking model names that carry a non-attribute variant bracket such
 * as `provider/model[1m][high]`.
 */
function isBracketAttributeBlock(rawBracket: string): boolean {
  if (rawBracket === "") {
    return false;
  }
  return rawBracket.split(",").every((rawPart) => {
    const part = rawPart.trim();
    if (!part) {
      return false;
    }
    if (part.includes("=")) {
      return true;
    }
    const token = part.toLowerCase();
    return token === CHAIN_ENTRY_DEFAULT_TOKEN || isChainEntryThinkingLevel(token);
  });
}

export function isChainEntryThinkingLevel(value: string): value is ChainEntryThinkingLevel {
  return (CHAIN_ENTRY_THINKING_LEVELS as readonly string[]).includes(value);
}

export function isChainEntryHarness(value: string): value is ChainEntryHarness {
  return (CHAIN_ENTRY_HARNESSES as readonly string[]).includes(value);
}

/**
 * Split the trailing `[level]` / `[harness=<id>]` / `[level,harness=<id>]`
 * bracket off a chain entry. An entry with no trailing brackets comes back
 * untouched as its own `ref`, so this is safe to call on every entry ever
 * written.
 */
export function splitTrailingThinkingLevel(raw: string): ParsedChainEntry {
  const trimmed = (raw ?? "").trim();
  const match = TRAILING_LEVEL.exec(trimmed);
  if (!match) {
    return { ref: trimmed };
  }
  const ref = match[1].trim();
  const rawBracket = match[2].trim();

  // Reject split attribute brackets such as `provider/model[high][harness=claude]`
  // while leaving non-attribute model variant brackets like `provider/model[1m][high]`
  // as part of the model name.
  const earlierMatch = TRAILING_LEVEL.exec(ref);
  if (earlierMatch && isBracketAttributeBlock(earlierMatch[2].trim())) {
    const earlierBracket = earlierMatch[2].trim();
    const harnessAttr = rawBracket.includes("=")
      ? rawBracket
      : earlierBracket.includes("=")
        ? earlierBracket
        : undefined;
    return {
      ref,
      invalidThinking: rawBracket || "[]",
      ...(harnessAttr !== undefined ? { invalidHarness: harnessAttr } : {}),
    };
  }

  if (rawBracket === "") {
    return { ref };
  }

  const parts = rawBracket.split(",");
  let thinking: ChainEntryThinkingLevel | undefined;
  let harness: ChainEntryHarness | undefined;
  let seenThinking = false;
  let seenHarness = false;
  let invalidThinking: string | undefined;
  let invalidHarness: string | undefined;

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (part === "") {
      invalidThinking ??= rawBracket;
      continue;
    }
    const eq = part.indexOf("=");
    if (eq >= 0) {
      const key = part.slice(0, eq).trim().toLowerCase();
      const rawValue = part.slice(eq + 1).trim();
      const value = rawValue.toLowerCase();
      if (key !== "harness") {
        invalidThinking ??= part;
        invalidHarness ??= part;
        continue;
      }
      if (seenHarness) {
        invalidThinking ??= rawBracket;
        invalidHarness = rawBracket;
        continue;
      }
      seenHarness = true;
      if (value === "") {
        invalidThinking ??= part;
        invalidHarness ??= "";
        continue;
      }
      if (value === CHAIN_ENTRY_AUTO_HARNESS_TOKEN) {
        continue;
      }
      if (isChainEntryHarness(value)) {
        harness = value;
      } else {
        invalidThinking ??= part;
        invalidHarness ??= rawValue;
      }
      continue;
    }

    const token = part.toLowerCase();
    if (seenThinking) {
      invalidThinking ??= rawBracket;
      continue;
    }
    seenThinking = true;
    if (token === CHAIN_ENTRY_DEFAULT_TOKEN) {
      continue;
    }
    if (isChainEntryThinkingLevel(token)) {
      thinking = token;
    } else {
      invalidThinking ??= part;
    }
  }

  if (invalidThinking !== undefined || invalidHarness !== undefined) {
    return {
      ref,
      invalidThinking: invalidThinking ?? invalidHarness ?? rawBracket,
      ...(invalidHarness !== undefined ? { invalidHarness } : {}),
    };
  }

  return {
    ref,
    ...(thinking !== undefined ? { thinking } : {}),
    ...(harness !== undefined ? { harness } : {}),
  };
}

/** Alias for `splitTrailingThinkingLevel`: the one chain-entry parser. */
export const parseChainEntry = splitTrailingThinkingLevel;

/**
 * Plain validation error for a chain entry, or undefined when the bracket
 * grammar and presence of a model ref are valid. Mirrors runtime's
 * `describeChainEntryError` so every surface gives the same diagnostic.
 */
export function describeChainEntryError(
  raw: string,
  parsed: ParsedChainEntry = splitTrailingThinkingLevel(raw),
): string | undefined {
  const earlierMatch = TRAILING_LEVEL.exec(parsed.ref);
  if (
    earlierMatch &&
    isBracketAttributeBlock(earlierMatch[2].trim()) &&
    (parsed.invalidThinking !== undefined || parsed.invalidHarness !== undefined)
  ) {
    return (
      `"${raw}": combine thinking level and harness preference inside one trailing bracket, ` +
      `for example [high,harness=claude].`
    );
  }
  if (parsed.invalidHarness !== undefined) {
    if (parsed.invalidHarness === "") {
      return (
        `"${raw}": harness preference cannot be empty. ` +
        `Use one of ${CHAIN_ENTRY_HARNESSES.join(", ")}, or omit harness for Auto.`
      );
    }
    if (parsed.invalidHarness.includes(",")) {
      return (
        `"${raw}": duplicate harness preference ("${parsed.invalidHarness}"). ` +
        `Specify at most one harness from ${CHAIN_ENTRY_HARNESSES.join(", ")}, or omit harness for Auto.`
      );
    }
    if (parsed.invalidHarness.includes("=")) {
      return (
        `"${raw}": "${parsed.invalidHarness}" is not a valid chain-entry option. ` +
        `Use a thinking level (${CHAIN_ENTRY_THINKING_LEVELS.join(", ")}) and/or harness=<id> (${CHAIN_ENTRY_HARNESSES.join(", ")}).`
      );
    }
    return (
      `"${raw}": "${parsed.invalidHarness}" is not a known harness. ` +
      `Use one of ${CHAIN_ENTRY_HARNESSES.join(", ")}, or omit harness for Auto.`
    );
  }
  if (parsed.invalidThinking !== undefined) {
    return (
      `"${raw}": "${parsed.invalidThinking}" is not a thinking level. ` +
      `Use one of ${CHAIN_ENTRY_THINKING_LEVELS.join(", ")}, or omit the brackets for the default.`
    );
  }
  if (!parsed.ref) {
    return parsed.harness !== undefined
      ? `"${raw}": a harness preference needs a model in front of it.`
      : `"${raw}": a thinking level needs a model in front of it.`;
  }
  return undefined;
}

/**
 * Canonical dedupe identity for a chain entry: lower-cased `ref` plus any valid
 * `harness` preference. Same model on two different harnesses (or one harness +
 * Auto) produces distinct keys so both entries keep their order, while
 * equivalent spellings of the same entry collapse to one key.
 */
export function chainEntryDedupeKey(raw: string): string {
  const parsed = splitTrailingThinkingLevel(raw);
  if (parsed.invalidThinking !== undefined || parsed.invalidHarness !== undefined) {
    return (raw ?? "").trim().toLowerCase();
  }
  const refKey = parsed.ref.trim().toLowerCase();
  return parsed.harness ? `${refKey}\u0000harness=${parsed.harness}` : refKey;
}

/**
 * Write a chain entry from its ref, optional thinking level, and optional
 * harness preference. Idempotent on `ref`.
 *
 * - Omitting `harness` (`undefined`) preserves any valid harness preference
 *   already carried on `ref`, so a 2-argument caller changing only the level
 *   never silently drops a harness preference.
 * - Passing `null` or `"auto"` explicitly clears the harness preference to Auto.
 * - Passing an unknown or empty harness throws `RangeError` (fail closed).
 * - Neither `default` (thinking) nor `auto` (harness) is ever written.
 */
export function formatChainEntry(
  ref: string,
  thinking?: ChainEntryThinkingLevel | typeof CHAIN_ENTRY_DEFAULT_TOKEN | null,
  harness?: ChainEntryHarness | typeof CHAIN_ENTRY_AUTO_HARNESS_TOKEN | null,
): string {
  const parsed = splitTrailingThinkingLevel(ref);
  const bare =
    parsed.invalidThinking === undefined && parsed.invalidHarness === undefined ? parsed.ref : (ref ?? "").trim();
  const resolvedThinking = !thinking || thinking === CHAIN_ENTRY_DEFAULT_TOKEN ? undefined : thinking;

  let resolvedHarness: ChainEntryHarness | undefined;
  if (harness === undefined) {
    resolvedHarness = parsed.harness;
  } else if (harness === null) {
    resolvedHarness = undefined;
  } else {
    const normalized = harness.trim().toLowerCase();
    if (normalized === CHAIN_ENTRY_AUTO_HARNESS_TOKEN) {
      resolvedHarness = undefined;
    } else if (isChainEntryHarness(normalized)) {
      resolvedHarness = normalized;
    } else {
      throw new RangeError(
        `"${harness}" is not a known harness. Use one of ${CHAIN_ENTRY_HARNESSES.join(", ")}, or omit harness for Auto.`,
      );
    }
  }

  const attrs: string[] = [];
  if (resolvedThinking) {
    attrs.push(resolvedThinking);
  }
  if (resolvedHarness) {
    attrs.push(`harness=${resolvedHarness}`);
  }
  return attrs.length > 0 ? `${bare}[${attrs.join(",")}]` : bare;
}
