/**
 * Links in a provider's answer that open a file with no token, kept out of what an agent reads.
 *
 * Some APIs answer an ordinary listing with a short-lived link to each file's content that works
 * without the connection: Microsoft Graph's `@microsoft.graph.downloadUrl`, for one. Through the
 * common request such a link would reach the agent, and from there any host, which the
 * capability's one host does not cover. Which keys carry such links is data on the provider's API
 * target; this takes their values out of the answer's text and says so in their place.
 *
 * It reads the text rather than parsing it, so it works on an answer cut short at the size limit,
 * and leaves every other byte as the provider sent it.
 */

/** Keys whose values open content with no token, at any depth; on every path, or only on paths holding `onPathsWith`. */
export type TokenFreeLinkRule = { keys: readonly string[]; onPathsWith?: string };

export const LEFT_OUT = "[left out: a link that opens it with no sign-in]";

/** A value with nothing in it holds no link, so it stays as it is and is not counted. */
const EMPTY_VALUE = /^(?:\[\s*\]|\{\s*\}|null|"")$/;

const WHITESPACE = new Set([" ", "\t", "\n", "\r"]);

function skipSpace(text: string, at: number): number {
  while (at < text.length && WHITESPACE.has(text[at])) {
    at += 1;
  }
  return at;
}

/** Where a JSON string that opens at `at` ends, past its closing quote, and whether it closed before the text ran out. */
function stringEnd(text: string, at: number): { end: number; closed: boolean } {
  for (let i = at + 1; i < text.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
    } else if (text[i] === '"') {
      return { end: i + 1, closed: true };
    }
  }
  return { end: text.length, closed: false };
}

/** Where the JSON value that starts at `at` ends, and whether the text ran out first. */
function valueEnd(text: string, at: number): { end: number; complete: boolean } {
  const first = text[at];
  if (first === '"') {
    const string = stringEnd(text, at);
    return { end: string.end, complete: string.closed };
  }
  if (first === "{" || first === "[") {
    let depth = 0;
    for (let i = at; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '"') {
        const string = stringEnd(text, i);
        if (!string.closed) {
          break;
        }
        i = string.end - 1;
      } else if (ch === "{" || ch === "[") {
        depth += 1;
      } else if (ch === "}" || ch === "]") {
        depth -= 1;
        if (depth === 0) {
          return { end: i + 1, complete: true };
        }
      }
    }
    return { end: text.length, complete: false };
  }
  let i = at;
  while (i < text.length && !",}]".includes(text[i])) {
    i += 1;
  }
  return { end: i, complete: i < text.length };
}

/** The keys that apply to a request on `path`. */
export function tokenFreeLinkKeys(rules: readonly TokenFreeLinkRule[], path: string): string[] {
  const lowerPath = path.toLowerCase();
  return [
    ...new Set(
      rules
        .filter((rule) => !rule.onPathsWith || lowerPath.includes(rule.onPathsWith.toLowerCase()))
        .flatMap((rule) => rule.keys),
    ),
  ];
}

/**
 * The answer with each named key's value replaced by `LEFT_OUT`. A value the text cuts short is
 * dropped with everything after it, and `cut` says so, so a link is never half handed over.
 */
export function withoutTokenFreeLinks(
  text: string,
  keys: readonly string[],
): { text: string; leftOut: number; cut: boolean } {
  if (keys.length === 0) {
    return { text, leftOut: 0, cut: false };
  }
  const wanted = new Set(keys);
  let out = "";
  let from = 0;
  let leftOut = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '"') {
      continue;
    }
    const string = stringEnd(text, i);
    if (!string.closed) {
      break;
    }
    const close = string.end;
    let key: string;
    try {
      key = JSON.parse(text.slice(i, close)) as string;
    } catch {
      i = close - 1;
      continue;
    }
    const colon = skipSpace(text, close);
    if (text[colon] !== ":" || !wanted.has(key)) {
      // A value's own text is skipped whole, so a string that only reads like a key is never taken for one.
      i = close - 1;
      continue;
    }
    const start = skipSpace(text, colon + 1);
    if (start >= text.length) {
      return { text: out + text.slice(from, i), leftOut, cut: true };
    }
    const value = valueEnd(text, start);
    if (!value.complete) {
      return { text: out + text.slice(from, i), leftOut: leftOut + 1, cut: true };
    }
    if (EMPTY_VALUE.test(text.slice(start, value.end).trim())) {
      i = value.end - 1;
      continue;
    }
    out += text.slice(from, start) + JSON.stringify(LEFT_OUT);
    from = value.end;
    leftOut += 1;
    i = value.end - 1;
  }
  return { text: from === 0 ? text : out + text.slice(from), leftOut, cut: false };
}
