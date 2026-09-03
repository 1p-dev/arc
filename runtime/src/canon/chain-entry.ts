/**
 * Canon fact: the grammar of a routing chain entry, and the thinking level it
 * may carry.
 *
 * A chain entry is the string an operator or an agent writes into a model
 * chain -- the default models list, a rule's chain, a named list, a per-chat
 * route, an activation. It has always been `provider/model`, with an optional
 * trailing account (`provider/model@profile`, split by
 * agents/model-ref-profile.ts). Since 2026-09-03 it may also end in a thinking
 * level in square brackets:
 *
 *   anthropic/claude-opus-4-8[high]
 *   anthropic/claude-sonnet-5[medium]
 *   openai/gpt-5.5@work[off]
 *
 * The level belongs to THAT entry and follows it: when the fallback answers,
 * the fallback's own level applies (operator ruling, 2026-09-03: "opus at
 * high, sonnet at medium"; "each entry in the rule has its own thinking
 * level"). No suffix means the entry has no level of its own and the defaults
 * ladder decides (`thinking-precedence.ts`). `[default]` is accepted on input
 * and means the same as no suffix; the formatter never writes it.
 *
 * Square brackets because no curated id contains one, `@` is the account, `:`
 * appears inside Ollama and OpenRouter ids, and the codex harness already
 * spells effort this way (`gpt-5.5[high]`). The level is always the LAST token
 * of the entry; an account suffix precedes it.
 *
 * Three readers share this grammar and none of them may parse it on their own:
 * the router's chain compiler (which strips the level before it parses the
 * ref, so aliasing, dedupe and the drop reasons see the plain ref), the zod
 * write boundary (which refuses a token outside the vocabulary before it is
 * persisted), and the UI's chain editor, which cannot import this file and
 * carries a copy in `ui/src/lib/chainEntry.ts`, pinned by
 * `chain-entry.ui-parity.test.ts`.
 *
 * The level vocabulary itself is the catalogue's (`EFFORT_LEVEL_ORDER` plus
 * `adaptive`); this module derives from it and adds no list of its own.
 */
import { EFFORT_LEVEL_ORDER, type EffortLevel } from "../catalog/curated-models.js";

/** Every level a chain entry may name, ordinals in catalogue order and `adaptive` last. */
export const CHAIN_ENTRY_THINKING_LEVELS: readonly EffortLevel[] = [...EFFORT_LEVEL_ORDER, "adaptive"];

/** The token that means "no level of its own"; accepted on input, never written. */
export const CHAIN_ENTRY_DEFAULT_TOKEN = "default";

export type ParsedChainEntry = {
  /** The entry with its level suffix removed: `provider/model`, or `provider/model@profile`. */
  ref: string;
  /** The level the entry names, when it names a known one. */
  thinking?: EffortLevel;
  /**
   * A bracketed token that is not a level and not `default`, as written. The
   * ref is still returned without it so a reporter can say what the entry
   * would have named; a writer must refuse the entry.
   */
  invalidThinking?: string;
};

const TRAILING_LEVEL = /^([\s\S]*?)\s*\[([^[\]]*)\]$/;

export function isChainEntryThinkingLevel(value: string): value is EffortLevel {
  return (CHAIN_ENTRY_THINKING_LEVELS as readonly string[]).includes(value);
}

/**
 * Split the trailing `[level]` off a chain entry. An entry with no trailing
 * brackets comes back untouched as its own `ref`, so this is safe to call on
 * every entry ever written.
 */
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

/**
 * Write a chain entry from its ref and level. Idempotent on the ref: a ref that
 * already carries a level suffix has it replaced, not doubled, so an editor can
 * call this on whatever it was handed. No level, or `default`, writes the bare
 * ref.
 */
export function formatChainEntry(
  ref: string,
  thinking?: EffortLevel | typeof CHAIN_ENTRY_DEFAULT_TOKEN | null,
): string {
  const bare = splitTrailingThinkingLevel(ref).ref;
  if (!thinking || thinking === CHAIN_ENTRY_DEFAULT_TOKEN) {
    return bare;
  }
  return `${bare}[${thinking}]`;
}
