/**
 * Narrowing a page's candidates before a model sees them: the exact-label
 * match that needs no model at all, and the shortlist that cuts a large page
 * (Wikipedia gives two to three thousand elements) to what a decision model
 * takes in one question. Pure.
 */

import type { LocateCandidate } from "./candidates.js";

/** Options a model sees per question: Jev takes 255 and one is "none". */
export const LOCATE_MAX_OPTIONS = 254;

/**
 * Page chrome (search, sign-in, menus) comes first in a page and is kept
 * whatever the phrase says, which is what lets an English phrase still reach
 * German Wikipedia's "Anmelden" (benchmark, 2026-11-02).
 */
export const PAGE_TOP_KEPT = 48;

const CJK = /[぀-ヿ㐀-鿿가-힯]/u;

/** Words as five-letter stems, and CJK runs as character pairs (no spaces to split on). */
function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (CJK.test(word)) {
      for (let i = 0; i < word.length - 1; i++) {
        out.add(word.slice(i, i + 2));
      }
      if (word.length === 1) {
        out.add(word);
      }
    } else if (word.length > 1) {
      out.add(word.length > 5 ? word.slice(0, 5) : word);
    }
  }
  return out;
}

/** `hits` counts the phrase's words the candidate shares, whatever their weight. */
type Scored = { candidate: LocateCandidate; score: number; hits: number };

/**
 * Candidates scored by word overlap with the phrase, best first, ties in page
 * order. Words are weighted by rarity across the page, so "the" or "in" counts
 * for almost nothing, and a match in the label counts double. Plain overlap
 * kept the wrong 254 of Wikipedia's elements twice in the benchmark.
 */
function byPhrase(candidates: readonly LocateCandidate[], phrase: string): Scored[] {
  const want = tokens(phrase);
  const docs = candidates.map((candidate) => ({
    candidate,
    label: tokens(candidate.label),
    rest: tokens(`${candidate.near} ${candidate.section} ${candidate.after}`),
  }));
  const seenIn = new Map<string, number>();
  for (const doc of docs) {
    for (const token of want) {
      if (doc.label.has(token) || doc.rest.has(token)) {
        seenIn.set(token, (seenIn.get(token) ?? 0) + 1);
      }
    }
  }
  const weight = (token: string): number => Math.log(candidates.length / (seenIn.get(token) ?? candidates.length));
  return docs
    .map((doc) => {
      let score = 0;
      let hits = 0;
      for (const token of want) {
        const inLabel = doc.label.has(token);
        if (inLabel || doc.rest.has(token)) {
          hits += inLabel ? 2 : 1;
          score += (inLabel ? 2 : 1) * weight(token);
        }
      }
      return { candidate: doc.candidate, score, hits };
    })
    .toSorted((a, b) => b.score - a.score || b.hits - a.hits || a.candidate.order - b.candidate.order);
}

/** At most `limit` candidates, in page order: the first PAGE_TOP_KEPT, then the best by phrase. */
export function shortlist(
  candidates: readonly LocateCandidate[],
  phrase: string,
  limit: number = LOCATE_MAX_OPTIONS,
): LocateCandidate[] {
  if (candidates.length <= limit) {
    return [...candidates];
  }
  const top = new Set(candidates.slice(0, Math.min(PAGE_TOP_KEPT, limit)));
  const rest = byPhrase(
    candidates.filter((candidate) => !top.has(candidate)),
    phrase,
  );
  return [...top, ...rest.slice(0, limit - top.size).map((entry) => entry.candidate)].toSorted(
    (a, b) => a.order - b.order,
  );
}

/**
 * The `count` candidates that share a word with the phrase, best first, for a
 * reply that names the closest. A word every element shares weighs nothing in
 * the ranking but still counts as shared: "continue" on a page whose only
 * buttons both say Continue must name both.
 */
export function closest(candidates: readonly LocateCandidate[], phrase: string, count: number): LocateCandidate[] {
  return byPhrase(candidates, phrase)
    .filter((entry) => entry.hits > 0)
    .slice(0, count)
    .map((entry) => entry.candidate);
}

const fold = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();

const stripOuterQuotes = (text: string): string => {
  const trimmed = text.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
};

/**
 * Common role words an agent attaches to an element's accessible name, e.g.
 * "the Approve button", "button Approve", "the API key input field", or
 * "the search box". Longer multi-word phrases come first so "input field" and
 * "search box" match before "field" or "box". Only specific single-purpose
 * roles (`allowLone`) match with no name at all (so "the button" never clicks
 * a lone button blindly, while "the search box" matches a lone searchbox).
 */
const ROLE_NOUNS: ReadonlyArray<{ phrase: string; roles: ReadonlySet<string>; allowLone?: boolean }> = [
  { phrase: "radio button", roles: new Set(["radio"]) },
  { phrase: "search box", roles: new Set(["searchbox"]), allowLone: true },
  { phrase: "search field", roles: new Set(["searchbox"]), allowLone: true },
  { phrase: "search input", roles: new Set(["searchbox"]), allowLone: true },
  { phrase: "search bar", roles: new Set(["searchbox"]), allowLone: true },
  { phrase: "searchbox", roles: new Set(["searchbox"]), allowLone: true },
  { phrase: "input field", roles: new Set(["textbox", "searchbox", "combobox", "spinbutton", "edit", "textfield"]) },
  { phrase: "input box", roles: new Set(["textbox", "searchbox", "combobox", "spinbutton", "edit", "textfield"]) },
  { phrase: "text field", roles: new Set(["textbox", "searchbox", "combobox", "edit", "textfield"]) },
  { phrase: "text input", roles: new Set(["textbox", "searchbox", "combobox", "edit", "textfield"]) },
  { phrase: "text box", roles: new Set(["textbox", "searchbox", "combobox", "edit", "textfield"]) },
  { phrase: "textbox", roles: new Set(["textbox", "searchbox", "combobox", "edit", "textfield"]) },
  { phrase: "check box", roles: new Set(["checkbox"]) },
  { phrase: "checkbox", roles: new Set(["checkbox"]) },
  { phrase: "combo box", roles: new Set(["combobox", "listbox"]) },
  { phrase: "combobox", roles: new Set(["combobox", "listbox"]) },
  { phrase: "select box", roles: new Set(["combobox", "listbox"]) },
  { phrase: "drop-down", roles: new Set(["combobox", "listbox"]) },
  { phrase: "dropdown", roles: new Set(["combobox", "listbox"]) },
  { phrase: "list box", roles: new Set(["listbox"]) },
  { phrase: "listbox", roles: new Set(["listbox"]) },
  { phrase: "menu item", roles: new Set(["menuitem"]) },
  { phrase: "menuitem", roles: new Set(["menuitem"]) },
  { phrase: "spin button", roles: new Set(["spinbutton"]) },
  { phrase: "spinbutton", roles: new Set(["spinbutton"]) },
  { phrase: "button", roles: new Set(["button"]) },
  { phrase: "link", roles: new Set(["link"]) },
  { phrase: "input", roles: new Set(["textbox", "searchbox", "combobox", "spinbutton", "edit", "textfield"]) },
  { phrase: "field", roles: new Set(["textbox", "searchbox", "combobox", "spinbutton", "edit", "textfield"]) },
  { phrase: "box", roles: new Set(["textbox", "searchbox", "combobox", "edit", "textfield"]) },
  { phrase: "radio", roles: new Set(["radio"]) },
  { phrase: "select", roles: new Set(["combobox", "listbox"]) },
  { phrase: "option", roles: new Set(["option"]) },
  { phrase: "tab", roles: new Set(["tab"]) },
  { phrase: "switch", roles: new Set(["switch"]) },
  { phrase: "toggle", roles: new Set(["switch"]) },
  { phrase: "slider", roles: new Set(["slider"]) },
];

const candidateRole = (candidate: LocateCandidate): string => candidate.role.toLowerCase().replace(/^ax/, "");

function matchRoleAndName(
  candidates: readonly LocateCandidate[],
  roles: ReadonlySet<string>,
  name: string,
): LocateCandidate | null {
  const hits = candidates.filter((candidate) => roles.has(candidateRole(candidate)) && fold(candidate.label) === name);
  return hits.length === 1 ? hits[0] : null;
}

/**
 * The one candidate whose label is the phrase, or whose role and label match a
 * plain role-qualified phrase (such as "the Approve button", "button Approve",
 * "the API key input field", or a lone searchbox for "the search box"); none
 * when no candidate or several match.
 */
export function exactMatch(candidates: readonly LocateCandidate[], phrase: string): LocateCandidate | null {
  const wanted = fold(phrase);
  if (!wanted) {
    return null;
  }
  const direct = candidates.filter((candidate) => fold(candidate.label) === wanted);
  if (direct.length === 1) {
    return direct[0];
  }
  if (direct.length > 1) {
    return null;
  }

  const core = wanted.replace(/^(?:the|a|an)\s+/, "");
  for (const entry of ROLE_NOUNS) {
    // Exact lone specific role phrase (e.g. "the search box" -> single searchbox).
    if (entry.allowLone && core === entry.phrase) {
      const loneHits = candidates.filter((candidate) => entry.roles.has(candidateRole(candidate)));
      if (loneHits.length === 1) {
        return loneHits[0];
      }
      if (loneHits.length > 1) {
        return null;
      }
    }
    // "<name> <role>" (e.g. "the Approve button", "the API key input field").
    const trailing = ` ${entry.phrase}`;
    if (core.endsWith(trailing)) {
      const name = stripOuterQuotes(core.slice(0, -trailing.length));
      if (name) {
        const hit = matchRoleAndName(candidates, entry.roles, name);
        if (hit) {
          return hit;
        }
      }
    }
    // "<role> <name>" (e.g. "button Approve", "textbox Email").
    const leading = `${entry.phrase} `;
    if (core.startsWith(leading)) {
      const name = stripOuterQuotes(core.slice(leading.length));
      if (name) {
        const hit = matchRoleAndName(candidates, entry.roles, name);
        if (hit) {
          return hit;
        }
      }
    }
  }
  return null;
}
