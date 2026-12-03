/**
 * Pure structural HTML origin-isolation validator for proxied CLIProxyAPI
 * Management Center documents (`management.html`).
 *
 * Scans HTML opening tags in a single O(n) pass (skipping `<script>` and
 * `<style>` text bodies so inlined JS/CSS strings never false-positive) and
 * fails closed on non-HTML documents, `<base>` tags, `<meta http-equiv="refresh">`,
 * and external-origin executable, framing, or form attributes.
 */

const EXTERNAL_URL_RE = /^(?:https?:|\/\/|javascript:|vbscript:)/iu;

const EXTERNAL_URL_ATTRS_BY_TAG: Readonly<Record<string, readonly string[]>> = {
  script: ["src"],
  link: ["href"],
  iframe: ["src"],
  frame: ["src"],
  object: ["data"],
  embed: ["src"],
  form: ["action"],
  source: ["src"],
};

export type RouterPanelHtmlValidationResult =
  | { ok: true }
  | {
      ok: false;
      code:
        | "not_html_document"
        | "forbidden_base_tag"
        | "forbidden_meta_refresh"
        | "external_origin_reference";
      detail: string;
    };

function parseTagAttributes(rawAttrs: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(rawAttrs)) !== null) {
    const name = match[1]?.toLowerCase();
    if (!name) {
      continue;
    }
    const value = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (!attrs.has(name)) {
      attrs.set(name, value);
    }
  }
  return attrs;
}

function findOpeningTagEnd(html: string, startIndex: number): number {
  let cursor = startIndex;
  let quote: string | null = null;
  while (cursor < html.length) {
    const ch = html.charAt(cursor);
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return cursor;
    }
    cursor += 1;
  }
  return html.length;
}

function findRawTextCloseIndex(lowerHtml: string, tagName: "script" | "style", fromIndex: number): number {
  const closeMarker = `</${tagName}`;
  const closeIdx = lowerHtml.indexOf(closeMarker, fromIndex);
  if (closeIdx < 0) {
    return lowerHtml.length;
  }
  const closeEnd = lowerHtml.indexOf(">", closeIdx + closeMarker.length);
  return closeEnd >= 0 ? closeEnd + 1 : lowerHtml.length;
}

function checkOpeningTag(tagName: string, attrs: ReadonlyMap<string, string>): RouterPanelHtmlValidationResult | null {
  if (tagName === "base") {
    return {
      ok: false,
      code: "forbidden_base_tag",
      detail: "Upstream management.html contains a forbidden <base> tag.",
    };
  }
  if (tagName === "meta" && attrs.get("http-equiv")?.toLowerCase() === "refresh") {
    return {
      ok: false,
      code: "forbidden_meta_refresh",
      detail: 'Upstream management.html contains a forbidden <meta http-equiv="refresh"> tag.',
    };
  }
  const checkedAttrs = EXTERNAL_URL_ATTRS_BY_TAG[tagName];
  if (checkedAttrs) {
    for (const attrName of checkedAttrs) {
      const value = attrs.get(attrName);
      if (value && EXTERNAL_URL_RE.test(value)) {
        return {
          ok: false,
          code: "external_origin_reference",
          detail: `Upstream management.html contains a cross-origin <${tagName} ${attrName}> reference.`,
        };
      }
    }
  }
  return null;
}

/** Validates upstream `management.html` structure against origin-isolation invariants. */
export function validateRouterPanelHtml(html: string): RouterPanelHtmlValidationResult {
  if (typeof html !== "string" || !html.trim()) {
    return { ok: false, code: "not_html_document", detail: "Upstream management.html was empty." };
  }
  const lower = html.toLowerCase();
  const hasHtmlRoot = lower.includes("<!doctype html") || /<html(?:\s|>)/u.test(lower);
  const hasStructure = /<(?:head|body|script)(?:\s|>)/u.test(lower);
  if (!hasHtmlRoot || !hasStructure) {
    return {
      ok: false,
      code: "not_html_document",
      detail: "Upstream management.html is not a valid HTML document.",
    };
  }

  let cursor = 0;
  const len = html.length;
  while (cursor < len) {
    const lt = html.indexOf("<", cursor);
    if (lt < 0) {
      break;
    }
    if (html.startsWith("<!--", lt)) {
      const endComment = html.indexOf("-->", lt + 4);
      cursor = endComment >= 0 ? endComment + 3 : len;
      continue;
    }
    const nextChar = html.charAt(lt + 1);
    if (nextChar === "!" || nextChar === "?" || nextChar === "/") {
      const end = html.indexOf(">", lt + 2);
      cursor = end >= 0 ? end + 1 : len;
      continue;
    }

    const gt = findOpeningTagEnd(html, lt + 1);
    if (gt >= len) {
      break;
    }

    const inside = html.slice(lt + 1, gt).trim();
    const tagMatch = /^([a-zA-Z][a-zA-Z0-9:-]*)(?:\s+([\s\S]*))?$/u.exec(inside);
    if (!tagMatch) {
      cursor = gt + 1;
      continue;
    }
    const tagName = tagMatch[1].toLowerCase();
    const rawAttrs = tagMatch[2] ?? "";
    const attrs = rawAttrs ? parseTagAttributes(rawAttrs) : new Map<string, string>();
    const failure = checkOpeningTag(tagName, attrs);
    if (failure) {
      return failure;
    }

    cursor =
      tagName === "script" || tagName === "style"
        ? findRawTextCloseIndex(lower, tagName, gt + 1)
        : gt + 1;
  }

  return { ok: true };
}
