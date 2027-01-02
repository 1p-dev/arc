/**
 * Exact-match scrubbing of secret values out of returned text.
 *
 * The gateway's own commands never need this: `player-one-vault` hands material to a
 * child process and the Go launcher scrubs the child's streams on the way back
 * (`services/vault/internal/redact/writer.go`). A Sidekick computer has no
 * launcher -- the gateway sends the resolved values over the node socket and the
 * companion substitutes them before spawn -- so the return path is scrubbed
 * here instead, with the same rules the Go writer implements:
 *
 * - exact byte-for-byte matches only, never a transformed or encoded value;
 * - the longest value first, so a secret that contains another secret is
 *   replaced whole rather than leaving a tail behind;
 * - one fixed replacement, `[REDACTED]`, so the agent can see that something
 *   was removed and how many times.
 *
 * What it does NOT do is documented as loudly as what it does: base64, URL
 * encoding, a value the command reformatted, or a secret the command only
 * partially echoed all pass through. That limit is the same one the gateway
 * path has always had, and the Sidekick skill states it.
 */

export const SCRUB_REPLACEMENT = "[REDACTED]";

export type ScrubResult = {
  text: string;
  /** How many exact occurrences were replaced. */
  matches: number;
  /** Each distinct value that was found, so a caller can name what it removed. */
  found: string[];
};

/** Deduplicate, drop empties, and order longest first. */
export function orderScrubValues(values: Iterable<string>): string[] {
  return [...new Set([...values].filter((value) => value.length > 0))].toSorted(
    (left, right) => right.length - left.length || left.localeCompare(right),
  );
}

/**
 * Replace every exact occurrence of each value with `replacement` (`[REDACTED]`
 * unless a caller has its own surface's wording), longest first.
 */
export function scrubExactValues(
  text: string,
  values: readonly string[],
  replacement: string = SCRUB_REPLACEMENT,
): ScrubResult {
  return scrubOrderedValues(text, text ? orderScrubValues(values) : [], replacement);
}

/**
 * `scrubExactValues` for `patterns` already put in order by `orderScrubValues`, so a caller that masks many strings
 * against one list (every field of every item an answer holds) orders it once.
 */
export function scrubOrderedValues(
  text: string,
  patterns: readonly string[],
  replacement: string = SCRUB_REPLACEMENT,
): ScrubResult {
  if (!text || patterns.length === 0) {
    return { text, matches: 0, found: [] };
  }
  const segments: string[] = [];
  const found = new Set<string>();
  // Each value's next occurrence, searched again only once the scan has passed
  // it: a long output with many hits costs one pass per value, not one per hit.
  const nextAt = patterns.map((pattern) => text.indexOf(pattern));
  let index = 0;
  let matches = 0;
  while (index < text.length) {
    // The earliest match wins; at the same position the longest does, which is
    // what the ordering above already guarantees.
    let hitAt = -1;
    let hit = "";
    for (const [slot, pattern] of patterns.entries()) {
      let at = nextAt[slot] ?? -1;
      if (at !== -1 && at < index) {
        at = text.indexOf(pattern, index);
        nextAt[slot] = at;
      }
      if (at === -1) {
        continue;
      }
      if (hitAt === -1 || at < hitAt || (at === hitAt && pattern.length > hit.length)) {
        hitAt = at;
        hit = pattern;
      }
    }
    if (hitAt === -1) {
      segments.push(text.slice(index));
      break;
    }
    segments.push(text.slice(index, hitAt), replacement);
    index = hitAt + hit.length;
    matches += 1;
    found.add(hit);
  }
  return { text: segments.join(""), matches, found: [...found] };
}

/**
 * A cut at `at` moved beside every one of `values` that stands across it: "back" to where it starts, for the end of
 * what is kept, or "on" to where it ends, for the start. Half a value is never kept, since no check would find it.
 */
export function cutBesideValues(text: string, at: number, values: readonly string[], way: "back" | "on"): number {
  let cut = at;
  for (let moved = cut > 0 && cut < text.length; moved; ) {
    moved = false;
    for (const value of values) {
      const from = Math.max(0, cut - value.length + 1);
      // A match in this window stands across the cut.
      const found = value ? text.slice(from, cut + value.length - 1).indexOf(value) : -1;
      if (found !== -1) {
        cut = way === "back" ? from + found : from + found + value.length;
        moved = true;
      }
    }
  }
  return cut;
}

/**
 * Where in `text` the part starts that may still be completing one of `values`; `text.length` when none. What stands
 * before it can be decided now, and no value stands across it.
 */
export function storedValueSafeCut(text: string, values: readonly string[]): number {
  let cut = text.length;
  const look = (value: string, head: string, from: number) => {
    for (let at = text.indexOf(head, from); at !== -1 && at < cut; at = text.indexOf(head, at + 1)) {
      if (value.startsWith(text.slice(at))) {
        cut = at;
      }
    }
  };
  // The earliest place the text's end is the start of a value that is longer than what is there. A long start is found
  // by its first eight characters, a short one in the last seven: a run of dashes costs no more than words.
  const lastSeven = Math.max(0, text.length - 7);
  for (const value of values.filter(Boolean)) {
    const earliest = Math.max(0, text.length - value.length + 1);
    if (earliest < lastSeven) {
      look(value, value.slice(0, 8), earliest);
    }
    look(value, value[0], Math.max(earliest, lastSeven));
  }
  // A whole value that runs across the cut is held whole.
  return cutBesideValues(text, cut, values, "back");
}

export type StreamScrubber = {
  /** Scrub what can be decided now; hold back a possible partial match. */
  push: (chunk: string) => string;
  /** Release the held-back tail at end of stream. */
  flush: () => string;
  /** Occurrences replaced so far. */
  readonly matches: number;
};

/**
 * The streaming form, for output that arrives in chunks.
 *
 * A secret that straddles a chunk boundary would survive a per-chunk scrub, so
 * the tail that could still become a match is held back until the next chunk or
 * the flush -- the same hold the Go writer does with `pendingPrefixLength`.
 */
export function createStreamScrubber(values: readonly string[]): StreamScrubber {
  const patterns = orderScrubValues(values);
  let pending = "";
  let matches = 0;
  const scrubber: StreamScrubber = {
    push(chunk: string): string {
      if (patterns.length === 0) {
        return chunk;
      }
      pending += chunk;
      const cut = storedValueSafeCut(pending, patterns);
      const decidable = pending.slice(0, cut);
      pending = pending.slice(cut);
      const result = scrubOrderedValues(decidable, patterns);
      matches += result.matches;
      return result.text;
    },
    flush(): string {
      if (patterns.length === 0 || !pending) {
        const rest = pending;
        pending = "";
        return rest;
      }
      const result = scrubOrderedValues(pending, patterns);
      matches += result.matches;
      pending = "";
      return result.text;
    },
    get matches() {
      return matches;
    },
  };
  return scrubber;
}
