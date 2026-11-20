/**
 * Which results survive, and in what order: canonical deduplication across
 * query buckets, the bounded Fold weak-row fallback, the per-chat session cap
 * and the round-robin interleave that stops one loud provider filling the
 * answer.
 *
 * Split out of `context-search.ts` on 2026-08-30. Bodies verbatim.
 */

import { LEGACY_FOLD_TAG_PREFIX } from "../canon/memory-space-ref-legacy.js";
import { foldProjectSlugFromProvider } from "./context-search-format.js";
import {
  DEFAULT_SESSION_RESULTS_PER_CHAT,
  FOLD_RESULT_TARGET,
  FOLD_FINAL_CAP,
  FORGE_TEMPLATES_FINAL_CAP,
  FORGE_TEMPLATES_MIN_SCORE,
  FOLD_STRONG_SCORE,
  FOLD_WEAK_RESULT_LIMIT,
  MAX_SESSION_RESULTS_PER_CHAT,
  UnifiedResult,
} from "./context-search-shared.js";

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

/** Line-range suffix of a result path (`:12-40` / `:12`), or "" when absent. */
export function pathLineRange(path: string): string {
  const m = /(:\d+(-\d+)?)$/.exec(path);
  return m ? m[1] : "";
}

/** Whether a result carries any line information worth preserving through dedup. */
export function hasLineInfo(r: UnifiedResult): boolean {
  return pathLineRange(r.path) !== "" || (r.sections?.length ?? 0) > 0;
}

/** Union two section lists by range, keeping the best score and any snippet. */
export function mergeSections(
  a: UnifiedResult["sections"],
  b: UnifiedResult["sections"],
): NonNullable<UnifiedResult["sections"]> {
  const byRange = new Map<string, { range: string; score?: number; snippet?: string }>();
  for (const s of [...(a ?? []), ...(b ?? [])]) {
    const existing = byRange.get(s.range);
    if (!existing) {
      byRange.set(s.range, { ...s });
    } else {
      if ((s.score ?? -1) > (existing.score ?? -1)) {
        existing.score = s.score;
      }
      if (!existing.snippet && s.snippet) {
        existing.snippet = s.snippet;
      }
    }
  }
  return [...byRange.values()];
}

/** Union query provenance by angle, keeping the best score for each query. */
export function mergeQueryMatches(
  a: UnifiedResult["queryMatches"],
  b: UnifiedResult["queryMatches"],
): UnifiedResult["queryMatches"] {
  const byAngle = new Map<number, { angle: number; score?: number }>();
  for (const match of [...(a ?? []), ...(b ?? [])]) {
    const existing = byAngle.get(match.angle);
    if (!existing) {
      byAngle.set(match.angle, { ...match });
    } else if ((match.score ?? -1) > (existing.score ?? -1)) {
      existing.score = match.score;
    }
  }
  return byAngle.size > 0 ? [...byAngle.values()].toSorted((left, right) => left.angle - right.angle) : undefined;
}

/**
 * Merge two results that normalise to the same file. The winner's identity
 * (score, provider order) stands, but no line information is discarded:
 * sections are unioned, a rangeless winner adopts the loser's ranged path,
 * and the loser's own distinct top-level span survives as a section -- two
 * different chunks of one file must never collapse to a single span.
 */
export function mergeSameFileResults(winner: UnifiedResult, loser: UnifiedResult): UnifiedResult {
  const winnerRange = pathLineRange(winner.path);
  const loserRange = pathLineRange(loser.path);
  const adoptLoserSpan = !winnerRange && !!loserRange;
  const sections = mergeSections(winner.sections, loser.sections);
  const queryMatches = mergeQueryMatches(winner.queryMatches, loser.queryMatches);
  if (winnerRange && loserRange && loserRange !== winnerRange && !sections.some((s) => s.range === loserRange)) {
    sections.push({ range: loserRange, score: loser.score });
  }
  return {
    ...winner,
    provider: winner.provider !== loser.provider ? `${winner.provider}+${loser.provider}` : winner.provider,
    // A rangeless winner adopts the loser's ranged path (and its structured
    // line facts) so the span isn't lost.
    ...(adoptLoserSpan
      ? {
          path: loser.path,
          ...(loser.filePath ? { filePath: loser.filePath } : {}),
          ...(loser.lineStart != null ? { lineStart: loser.lineStart } : {}),
          ...(loser.lineEnd != null ? { lineEnd: loser.lineEnd } : {}),
        }
      : { path: winner.path }),
    snippet: winner.snippet.length >= loser.snippet.length ? winner.snippet : loser.snippet,
    ...(sections.length > 0 ? { sections } : {}),
    ...(queryMatches ? { queryMatches } : {}),
  };
}

/**
 * Which file a row is: its source and its path, never the path alone (#774).
 * A relative path only names a file inside the index that returned it, and
 * Memory Spaces are engram-shaped, so `memory.md` in one Space and `memory.md`
 * in another are two files. Keyed on the path alone they became one row, which
 * could carry one Space's text under the other Space's path and source.
 *
 * The source is the FIRST provider tag. Every merge below lists the row whose
 * path the result carries first (`fold:a+fts5`), so a row merged by an earlier
 * pass, or by the other query angle, still names its own source.
 */
function fileIdentity(r: UnifiedResult, normPath: string): string {
  const source = r.provider.split("+", 1)[0] ?? "";
  return `${source}\u0000${normPath}`;
}

export function deduplicateResults(results: UnifiedResult[]): UnifiedResult[] {
  const seen = new Map<string, UnifiedResult>();
  const seenKeyByResult = new Map<UnifiedResult, string>();
  const snippetSeen = new Map<string, UnifiedResult>();
  let nopathCounter = 0;

  const store = (key: string, r: UnifiedResult) => {
    seen.set(key, r);
    seenKeyByResult.set(r, key);
  };

  for (let r of results) {
    // Normalise path for dedup (strip line ranges)
    const normPath = r.path.replace(/:\d+(-\d+)?$/, "").trim();
    // Normalise the snippet for content-based dedup: lowercase, no whitespace
    // variance, and the WHOLE snippet rather than an opening slice.
    //
    // It used to be the first 60 characters, which is a guess about identity
    // rather than a fact (#677): two chunks of one document set, a boilerplate
    // header, or one shared opening sentence across two files in a Memory Space
    // all agree on 60 characters while being different results in different
    // files. Keying on the whole snippet collapses only rows whose content
    // really is the same.
    //
    // Compaction histories are distinct operation records addressed by their
    // compaction-entry paths; repeated history prose must not collapse them.
    const snippetKey =
      r.type === "compaction_report" ? "" : r.snippet ? r.snippet.toLowerCase().replace(/\s+/g, " ").trim() : "";

    // Content dedup, and the whole rule it follows:
    //
    //   - same file (same source AND same path, #774): fall through to the path
    //     merge below, which preserves both sides' line ranges and sections
    //     (`mergeSameFileResults`);
    //   - different files, identical snippets (one boilerplate paragraph copied
    //     into two documents): one row survives, the higher-scored one -- ties
    //     go to the copy carrying line information, then to the incumbent. It
    //     keeps its OWN path, span and score and wears the other's provider tag
    //     and query provenance. That tag is what #676's accounting reads to
    //     call a strand displayed, so a collapsed row is counted as
    //     shown-and-merged rather than as trimmed away;
    //   - different files whose snippets merely open the same way: two rows.
    //     Two different files are not one result.
    //
    // The last clause is #677. Providers push FTS5 hits before Fold hits, so on
    // an opening-sentence collision the Fold row was deterministically the one
    // discarded: its score, path, snippet and sections went, only its provider
    // name stayed behind on a row for a different file, and the fold interleave
    // group could lose its only member while the tag survived.
    if (snippetKey && snippetKey.length >= 30) {
      const dup = snippetSeen.get(snippetKey);
      if (!dup) {
        snippetSeen.set(snippetKey, r);
      } else {
        const dupNormPath = dup.path.replace(/:\d+(-\d+)?$/, "").trim();
        const sameFile = normPath !== "" && fileIdentity(dup, dupNormPath) === fileIdentity(r, normPath);
        if (!sameFile) {
          const dupScore = dup.score ?? -1;
          const score = r.score ?? -1;
          const incomingWins = score > dupScore || (score === dupScore && hasLineInfo(r) && !hasLineInfo(dup));
          if (incomingWins) {
            // Drop the incumbent copy and carry its provider tag onto this one.
            const dupKey = seenKeyByResult.get(dup);
            if (dupKey !== undefined) {
              seen.delete(dupKey);
              seenKeyByResult.delete(dup);
            }
            const queryMatches = mergeQueryMatches(r.queryMatches, dup.queryMatches);
            r = {
              ...r,
              provider: dup.provider !== r.provider ? `${r.provider}+${dup.provider}` : r.provider,
              ...(queryMatches ? { queryMatches } : {}),
            };
            snippetSeen.set(snippetKey, r);
          } else {
            // Keep the earlier copy; just record the extra provider.
            if (dup.provider !== r.provider) {
              dup.provider = `${dup.provider}+${r.provider}`;
            }
            const queryMatches = mergeQueryMatches(dup.queryMatches, r.queryMatches);
            if (queryMatches) {
              dup.queryMatches = queryMatches;
            }
            continue;
          }
        }
      }
    }

    if (!normPath) {
      // No path to dedup on -- keep as is
      store(`__nopath_${nopathCounter++}`, r);
      continue;
    }

    const fileKey = fileIdentity(r, normPath);
    const existing = seen.get(fileKey);
    if (!existing) {
      store(fileKey, r);
    } else {
      // Keep the result with the higher score, or the one with a score if the
      // other lacks one -- but merge so the loser's line ranges and sections
      // survive on the kept result.
      const existingScore = existing.score ?? -1;
      const newScore = r.score ?? -1;
      const merged = newScore > existingScore ? mergeSameFileResults(r, existing) : mergeSameFileResults(existing, r);
      seenKeyByResult.delete(existing);
      store(fileKey, merged);
    }
  }

  return [...seen.values()];
}

/** Round-robin query buckets before canonical deduplication. This preserves
 * angle fairness whilst emitting one row for a result found by both queries. */
export function aggregateQueryBuckets(buckets: ReadonlyArray<ReadonlyArray<UnifiedResult>>): UnifiedResult[] {
  const tagged: UnifiedResult[] = [];
  const maxLength = Math.max(0, ...buckets.map((bucket) => bucket.length));
  for (let rank = 0; rank < maxLength; rank++) {
    for (let angle = 0; angle < buckets.length; angle++) {
      const result = buckets[angle][rank];
      if (!result) {
        continue;
      }
      tagged.push({
        ...result,
        queryMatches: mergeQueryMatches(result.queryMatches, [
          { angle, ...(result.score != null ? { score: result.score } : {}) },
        ]),
      });
    }
  }
  return deduplicateResults(tagged);
}

export function bestResultScore(result: UnifiedResult): number | null {
  const scores = [result.score, ...(result.queryMatches ?? []).map((match) => match.score)].filter(
    (score): score is number => score != null && Number.isFinite(score),
  );
  return scores.length > 0 ? Math.max(...scores) : null;
}

/**
 * Whether a row came from a source the call named in `sources`: one of the
 * provider tags it carries (`fold:<slug>`, merged rows carry several) is in
 * `named`.
 */
export function fromNamedSource(result: UnifiedResult, named: ReadonlySet<string> | undefined): boolean {
  return !!named && named.size > 0 && result.provider.split("+").some((tag) => named.has(tag));
}

const byBestScore = (a: UnifiedResult, b: UnifiedResult) => (bestResultScore(b) ?? -1) - (bestResultScore(a) ?? -1);

/**
 * One provider's rows on the merged result, best score first and capped. The
 * per-source caps run inside each query bucket, so two queries could carry
 * two bucketfuls in q1, q2, q1 order; here the rows that only this provider
 * found are ordered by their best score across both queries and cut at the
 * cap, in the position the first of them held. Rows other providers also
 * found keep their place. Rows from a source the call named come first and
 * are never cut: they count towards the cap, and the others fill what is left.
 */
export function orderAndCapProviderRows(
  results: UnifiedResult[],
  isProviderOnly: (result: UnifiedResult) => boolean,
  cap: number,
  minScore?: number,
  named?: ReadonlySet<string>,
): UnifiedResult[] {
  const rows = results.filter(isProviderOnly);
  if (rows.length === 0) {
    return results;
  }
  // The floor reads the best score across queries; a row that carries no
  // score at all (a catalogue listing, say) is not a weak match and stays.
  const kept =
    minScore == null
      ? rows
      : rows.filter((row) => {
          const score = bestResultScore(row);
          return score == null || score >= minScore;
        });
  const asked = kept.filter((row) => fromNamedSource(row, named)).toSorted(byBestScore);
  const others = kept.filter((row) => !fromNamedSource(row, named)).toSorted(byBestScore);
  const ordered = [...asked, ...others.slice(0, Math.max(0, cap - asked.length))];
  const out: UnifiedResult[] = [];
  let placed = false;
  for (const result of results) {
    if (!isProviderOnly(result)) {
      out.push(result);
      continue;
    }
    if (!placed) {
      out.push(...ordered);
      placed = true;
    }
  }
  return out;
}

function isFoldOnlyResult(result: UnifiedResult): boolean {
  const providers = result.provider.split("+");
  return providers.length > 0 && providers.every((provider) => provider.startsWith(LEGACY_FOLD_TAG_PREFIX));
}

/** Fold-only rows by best score, at most FOLD_FINAL_CAP, except that a named
 *  source's rows are all kept, first. */
export function orderAndCapFoldResults(results: UnifiedResult[], named?: ReadonlySet<string>): UnifiedResult[] {
  return orderAndCapProviderRows(results, isFoldOnlyResult, FOLD_FINAL_CAP, undefined, named);
}

/** Forge template rows at or above FORGE_TEMPLATES_MIN_SCORE, by best score,
 *  at most FORGE_TEMPLATES_FINAL_CAP: a request about a job matched four
 *  people templates on the word "job" alone (2026-09-16), and two queries
 *  carried two bucketfuls. */
export function orderAndCapForgeTemplateResults(results: UnifiedResult[]): UnifiedResult[] {
  return orderAndCapProviderRows(
    results,
    (result) => result.provider === "forge_templates",
    FORGE_TEMPLATES_FINAL_CAP,
    FORGE_TEMPLATES_MIN_SCORE,
  );
}

/** Weak Fold-only rows fill a bounded fallback budget after full cross-query
 * deduplication. Strong, unscored and mixed-provider rows are protected, and
 * so is every row from a source the call named. */
export function filterFoldFallbackResults(results: UnifiedResult[], named?: ReadonlySet<string>): UnifiedResult[] {
  const protectedFoldResults: UnifiedResult[] = [];
  const weakFoldResults: Array<{ result: UnifiedResult; score: number; index: number }> = [];
  results.forEach((result, index) => {
    if (foldProjectSlugFromProvider(result.provider) === null) {
      return;
    }
    const providers = result.provider.split("+");
    const foldOnly = providers.length > 0 && providers.every((provider) => provider.startsWith(LEGACY_FOLD_TAG_PREFIX));
    const score = bestResultScore(result);
    if (!foldOnly || score === null || score >= FOLD_STRONG_SCORE || fromNamedSource(result, named)) {
      protectedFoldResults.push(result);
      return;
    }
    weakFoldResults.push({ result, score, index });
  });

  const weakBudget = Math.min(FOLD_WEAK_RESULT_LIMIT, Math.max(0, FOLD_RESULT_TARGET - protectedFoldResults.length));
  if (weakFoldResults.length <= weakBudget) {
    return results;
  }

  const keptWeak = new Set(
    weakFoldResults
      .toSorted(
        (left, right) =>
          right.score - left.score ||
          (right.result.queryMatches?.length ?? 0) - (left.result.queryMatches?.length ?? 0) ||
          left.index - right.index,
      )
      .slice(0, weakBudget)
      .map(({ result }) => result),
  );
  const weakResults = new Set(weakFoldResults.map(({ result }) => result));
  return results.filter((result) => !weakResults.has(result) || keptWeak.has(result));
}

// ---------------------------------------------------------------------------
// Interleaving -- round-robin across providers for diversity
// ---------------------------------------------------------------------------

export function capSessionResultsPerChat(results: UnifiedResult[]): UnifiedResult[] {
  const totals = new Map<string, number>();
  for (const result of results) {
    const sessionKey = result.session?.sessionKey;
    if (sessionKey) {
      totals.set(sessionKey, (totals.get(sessionKey) ?? 0) + 1);
    }
  }
  const counts = new Map<string, number>();
  return results.filter((result) => {
    const sessionKey = result.session?.sessionKey;
    if (!sessionKey || !result.session) {
      return true;
    }
    const count = counts.get(sessionKey) ?? 0;
    if (count >= MAX_SESSION_RESULTS_PER_CHAT) {
      return false;
    }
    counts.set(sessionKey, count + 1);
    result.session.matchTotal = totals.get(sessionKey);
    return true;
  });
}

/** Treat a chat as one top-level result. Each selected chat receives its two
 * best matches without consuming more result slots. Any unused top-level
 * capacity is then shared round-robin as extra matches, up to the hard
 * per-chat ceiling. */
export function allocateGroupedSessionResults(results: UnifiedResult[], limit: number): UnifiedResult[] {
  const topLevelLimit = Math.max(0, Math.floor(limit));
  if (topLevelLimit === 0) {
    return [];
  }

  const sessionCandidates = new Map<string, UnifiedResult[]>();
  for (const result of results) {
    const sessionKey = result.session?.sessionKey;
    if (!sessionKey) {
      continue;
    }
    const candidates = sessionCandidates.get(sessionKey);
    if (candidates) {
      candidates.push(result);
    } else {
      sessionCandidates.set(sessionKey, [result]);
    }
  }
  for (const candidates of sessionCandidates.values()) {
    for (const candidate of candidates) {
      if (candidate.session) {
        candidate.session.matchTotal = candidates.length;
      }
    }
  }

  const selected = new Set<UnifiedResult>();
  const selectedSessionKeys: string[] = [];
  const seenSessionKeys = new Set<string>();
  let topLevelCount = 0;
  for (const result of results) {
    const sessionKey = result.session?.sessionKey;
    if (sessionKey) {
      if (seenSessionKeys.has(sessionKey)) {
        continue;
      }
      seenSessionKeys.add(sessionKey);
      if (topLevelCount >= topLevelLimit) {
        continue;
      }
      selectedSessionKeys.push(sessionKey);
      topLevelCount++;
      continue;
    }
    if (topLevelCount >= topLevelLimit) {
      continue;
    }
    selected.add(result);
    topLevelCount++;
  }

  const selectedCounts = new Map<string, number>();
  for (const sessionKey of selectedSessionKeys) {
    const candidates = sessionCandidates.get(sessionKey) ?? [];
    const baseCount = Math.min(DEFAULT_SESSION_RESULTS_PER_CHAT, candidates.length);
    for (let index = 0; index < baseCount; index++) {
      selected.add(candidates[index]);
    }
    selectedCounts.set(sessionKey, baseCount);
  }

  let spareCapacity = topLevelLimit - topLevelCount;
  while (spareCapacity > 0) {
    let expanded = false;
    for (const sessionKey of selectedSessionKeys) {
      if (spareCapacity <= 0) {
        break;
      }
      const candidates = sessionCandidates.get(sessionKey) ?? [];
      const count = selectedCounts.get(sessionKey) ?? 0;
      if (count >= MAX_SESSION_RESULTS_PER_CHAT || count >= candidates.length) {
        continue;
      }
      selected.add(candidates[count]);
      selectedCounts.set(sessionKey, count + 1);
      spareCapacity--;
      expanded = true;
    }
    if (!expanded) {
      break;
    }
  }

  return results.filter((result) => selected.has(result));
}

/**
 * The rows the sources the call named returned, then the rest, each part
 * round-robin across its groups.
 *
 * `named` holds the row tags (`fold:<slug>`) of the sources the call named in
 * `sources`. Their rows take the first places, round-robin between the named
 * sources, and the other strands fill what the limit leaves. The round-robin
 * alone hands one slot per group per round in the order the strands were
 * pushed, Fold last: on the tenant in #676 five unnamed groups (fts5, skills,
 * tools, flows, triggers) took the five slots of `limit: 5`, and the pinned
 * Memory Space's single hit sat in the sixth (measured on the tenant,
 * 2026-09-03). A source the caller named is not a garnish to be trimmed by
 * strands they did not ask for, its own Memory Spaces among them.
 */
export function interleaveResults(results: UnifiedResult[], named?: ReadonlySet<string>): UnifiedResult[] {
  const asked = results.filter((result) => fromNamedSource(result, named));
  const rest = results.filter((result) => !fromNamedSource(result, named));
  return [
    ...roundRobin(asked, (result) => result.provider.split("+").find((tag) => named?.has(tag)) ?? result.provider),
    // By base provider: fold:x -> fold, fts5:session -> fts5, and so on.
    ...roundRobin(rest, (result) => result.provider.split("+")[0].split(":")[0]),
  ];
}

/** One row from each group in turn, each group best score first, the groups in the order they first appear. */
function roundRobin(results: readonly UnifiedResult[], groupOf: (result: UnifiedResult) => string): UnifiedResult[] {
  const groups = new Map<string, UnifiedResult[]>();
  for (const r of results) {
    const key = groupOf(r);
    const group = groups.get(key) ?? [];
    group.push(r);
    groups.set(key, group);
  }

  // Sort each group by score descending
  for (const group of groups.values()) {
    group.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  }

  const out: UnifiedResult[] = [];
  const groupArrays = [...groups.values()];
  let idx = 0;
  while (groupArrays.some((g) => g.length > 0)) {
    const group = groupArrays[idx % groupArrays.length];
    if (group.length > 0) {
      out.push(group.shift()!);
    }
    idx++;
  }

  return out;
}
