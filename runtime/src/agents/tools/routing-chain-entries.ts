import { formatChainEntry, splitTrailingThinkingLevel } from "../../canon/chain-entry.js";

/**
 * A chain as the agent wrote it, each entry normalised through the canon
 * grammar (`provider/model[@profile][ [level][,harness=<id>] ]`,
 * canon/chain-entry.ts): `[default]`, `[harness=auto]` and empty brackets drop
 * away and case/order are canonical, so the stored table reads the way the
 * editor writes it. An entry with a malformed or unknown token is kept as
 * written: the write boundary refuses it with the vocabulary in the message,
 * which is the answer the agent should see.
 */
export function normalizeChainEntries(models: unknown[]): string[] {
  return models
    .map((m) => chainEntryText(m).trim())
    .filter(Boolean)
    .map((raw) => {
      const entry = splitTrailingThinkingLevel(raw);
      return entry.invalidThinking === undefined && entry.invalidHarness === undefined && entry.ref
        ? formatChainEntry(entry.ref, entry.thinking, entry.harness ?? null)
        : raw;
    });
}

/** One chain entry as text. Not every entry arrives as a string: a chain comes in as JSON from a tool call. */
function chainEntryText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (value === null || value === undefined) {
    return "";
  }
  // Anything else is not an entry anyone wrote, and it is RENDERED rather than
  // dropped: the write boundary refuses a token it cannot parse and names it,
  // while a chain that quietly came back shorter reads as a write that worked.
  // JSON.stringify is typed `string` and answers undefined for what it cannot
  // render (a function, a symbol); a circular structure throws.
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}
