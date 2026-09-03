/**
 * The grammar of a routing chain entry, UI copy.
 *
 * A chain entry is the string written into a model chain (the default models
 * list, a rule's chain, the agent page's chain, a per-chat route):
 * `provider/model[@profile][ [level] ]`. The trailing bracketed token is the
 * thinking level that belongs to THAT entry and follows it through fallback
 * ("opus at high, sonnet at medium"); no brackets means the entry has no level
 * of its own and the instance defaults decide. `[default]` on input means the
 * same as no brackets and is never written.
 *
 * The owner of this rule is the runtime's `runtime/src/canon/chain-entry.ts`,
 * which the router and the write boundary read. This file cannot import it
 * across the wire, so it is a copy, and the runtime pins the two together in
 * `canon/chain-entry.ui-parity.test.ts`: change one, change both, or the
 * editor shows one level and the runner dispatches another.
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

export type ParsedChainEntry = {
  /** The entry with its level suffix removed. */
  ref: string;
  /** The level the entry names, when it names a known one. */
  thinking?: ChainEntryThinkingLevel;
  /** A bracketed token that is not a level and not `default`, as written. */
  invalidThinking?: string;
};

const TRAILING_LEVEL = /^([\s\S]*?)\s*\[([^[\]]*)\]$/;

export function isChainEntryThinkingLevel(value: string): value is ChainEntryThinkingLevel {
  return (CHAIN_ENTRY_THINKING_LEVELS as readonly string[]).includes(value);
}

/** Split the trailing `[level]` off a chain entry; an entry without one comes back untouched. */
export function splitTrailingThinkingLevel(raw: string): ParsedChainEntry {
  const trimmed = (raw ?? "").trim();
  const match = TRAILING_LEVEL.exec(trimmed);
  if (!match) {
    return { ref: trimmed };
  }
  const ref = match[1].trim();
  const token = match[2].trim().toLowerCase();
  if (token === "" || token === CHAIN_ENTRY_DEFAULT_TOKEN) {
    return { ref };
  }
  if (isChainEntryThinkingLevel(token)) {
    return { ref, thinking: token };
  }
  return { ref, invalidThinking: match[2].trim() };
}

/** Write a chain entry from its ref and level; idempotent on a ref that already carries one. */
export function formatChainEntry(
  ref: string,
  thinking?: ChainEntryThinkingLevel | typeof CHAIN_ENTRY_DEFAULT_TOKEN | null,
): string {
  const bare = splitTrailingThinkingLevel(ref).ref;
  if (!thinking || thinking === CHAIN_ENTRY_DEFAULT_TOKEN) {
    return bare;
  }
  return `${bare}[${thinking}]`;
}
