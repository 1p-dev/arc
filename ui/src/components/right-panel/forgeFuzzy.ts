/**
 * Tiny dependency-free fuzzy ranker for the forge catalogue search bar.
 *
 * Matches on name/title (highest weight), description, and the server-built
 * `searchText` content haystack (skills, capabilities, role text, knowledge).
 * A template is a candidate if every whitespace token appears somewhere in the
 * combined haystack OR the whole query is a subsequence of the name (so typos /
 * abbreviations like "snrdev" still surface "Senior Developer"). Candidates are
 * ranked by a weighted relevance score.
 */

import type { TemplateSummary } from "./forgePreviewShared";

/** True if every char of `q` appears in `h` in order (subsequence match). */
function isSubsequence(h: string, q: string): boolean {
  let i = 0;
  for (let k = 0; k < q.length; k++) {
    i = h.indexOf(q[k], i);
    if (i < 0) return false;
    i += 1;
  }
  return true;
}

/** Relevance score for a template against a query. 0 means "no match". */
export function scoreTemplate(t: TemplateSummary, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;

  const name = `${t.name ?? ""} ${t.title ?? ""}`.toLowerCase().trim();
  const desc = (t.description ?? "").toLowerCase();
  const content = (t.searchText ?? "").toLowerCase();
  const hay = `${name} ${desc} ${content}`;
  const tokens = q.split(/\s+/).filter(Boolean);

  const allTokens = tokens.every((tok) => hay.includes(tok));
  const nameSubseq = isSubsequence(name.replace(/\s+/g, ""), q.replace(/\s+/g, ""));
  if (!allTokens && !nameSubseq) return 0;

  let score = 0;
  if (name.includes(q)) score += 1000 - Math.min(name.indexOf(q), 100);
  else if (nameSubseq) score += 400;
  if (desc.includes(q)) score += 250;
  for (const tok of tokens) {
    if (name.includes(tok)) score += 60;
    else if (desc.includes(tok)) score += 30;
    else if (content.includes(tok)) score += 10;
  }
  // Break ties toward more specific (shorter) names.
  score -= Math.min(name.length, 60) * 0.1;
  return score;
}

/** Filter to matching templates, ranked by descending relevance (stable). */
export function fuzzyRank(list: TemplateSummary[], query: string): TemplateSummary[] {
  if (!query.trim()) return list;
  return list
    .map((t, i) => ({ t, i, s: scoreTemplate(t, query) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.t);
}
