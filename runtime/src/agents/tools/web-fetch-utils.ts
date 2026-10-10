import { sanitizeHtml, stripInvisibleUnicode } from "./web-fetch-visibility.js";

export type ExtractMode = "markdown" | "text";

const READABILITY_MAX_HTML_CHARS = 1_000_000;
const READABILITY_MAX_ESTIMATED_NESTING_DEPTH = 3_000;

let readabilityDepsPromise:
  | Promise<{
      Readability: typeof import("@mozilla/readability").Readability;
      parseHTML: typeof import("linkedom").parseHTML;
    }>
  | undefined;

async function loadReadabilityDeps(): Promise<{
  Readability: typeof import("@mozilla/readability").Readability;
  parseHTML: typeof import("linkedom").parseHTML;
}> {
  if (!readabilityDepsPromise) {
    readabilityDepsPromise = Promise.all([import("@mozilla/readability"), import("linkedom")]).then(
      ([readability, linkedom]) => ({
        Readability: readability.Readability,
        parseHTML: linkedom.parseHTML,
      }),
    );
  }
  try {
    return await readabilityDepsPromise;
  } catch (error) {
    readabilityDepsPromise = undefined;
    throw error;
  }
}

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/gi, (_, dec) => String.fromCharCode(Number.parseInt(dec, 10)));
}

function stripTags(value: string): string {
  return decodeEntities(value.replace(/<[^>]+>/g, ""));
}

function normalizeWhitespace(value: string): string {
  return value
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function htmlToMarkdown(html: string): { text: string; title?: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? normalizeWhitespace(stripTags(titleMatch[1])) : undefined;
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "");
  text = text.replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, body) => {
    const label = normalizeWhitespace(stripTags(body));
    if (!label) {
      return href;
    }
    return `[${label}](${href})`;
  });
  text = text.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, body) => {
    const prefix = "#".repeat(Math.max(1, Math.min(6, Number.parseInt(level, 10))));
    const label = normalizeWhitespace(stripTags(body));
    return `\n${prefix} ${label}\n`;
  });
  text = text.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, body) => {
    const label = normalizeWhitespace(stripTags(body));
    return label ? `\n- ${label}` : "";
  });
  text = text
    .replace(/<(br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|header|footer|table|tr|ul|ol)>/gi, "\n");
  text = stripTags(text);
  text = normalizeWhitespace(text);
  return { text, title };
}

/** The tags a page names its preview picture with, best first (Open Graph, then Twitter's card). */
const PREVIEW_IMAGE_KEYS = ["og:image:secure_url", "og:image:url", "og:image", "twitter:image", "twitter:image:src"];
/** The head is at the top; a page that never closes it is read this far. */
const PREVIEW_SCAN_CHARS = 512_000;
/** A real `<meta>` tag is short; a longer one is skipped unread. */
const MAX_META_TAG_CHARS = 2_048;
/** Candidates kept per tag name: the caller takes the first one it accepts. */
const MAX_PREVIEW_CANDIDATES = 8;

function isSpace(char: string | undefined): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\f";
}

/**
 * The attributes of one tag's attribute text, in order, names lower-cased,
 * read in one pass: each quoted value is closed with one `indexOf`, so an
 * unclosed quote costs the rest of the tag once, never once per attribute.
 */
function readTagAttributes(text: string): Array<[name: string, value: string]> {
  const out: Array<[string, string]> = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && (isSpace(text[i]) || text[i] === "/")) {
      i += 1;
    }
    const nameStart = i;
    while (i < text.length && !isSpace(text[i]) && text[i] !== "=" && text[i] !== "/") {
      i += 1;
    }
    const name = text.slice(nameStart, i).toLowerCase();
    while (i < text.length && isSpace(text[i])) {
      i += 1;
    }
    let value = "";
    if (text[i] === "=") {
      i += 1;
      while (i < text.length && isSpace(text[i])) {
        i += 1;
      }
      const quote = text[i];
      if (quote === '"' || quote === "'") {
        const close = text.indexOf(quote, i + 1);
        value = text.slice(i + 1, close === -1 ? text.length : close);
        i = close === -1 ? text.length : close + 1;
      } else {
        const valueStart = i;
        while (i < text.length && !isSpace(text[i])) {
          i += 1;
        }
        value = text.slice(valueStart, i);
      }
    }
    if (!name) {
      // A stray "=" or quote: step past it so the loop always moves on.
      i = Math.max(i, nameStart + 1);
      continue;
    }
    out.push([name, value]);
  }
  return out;
}

/** The `property` (or `name`, whichever comes first) and the first `content` of one `<meta>` tag. */
function readMetaTag(text: string): { key?: string; content?: string } {
  let key: string | undefined;
  let content: string | undefined;
  for (const [name, value] of readTagAttributes(text)) {
    if ((name === "property" || name === "name") && key === undefined) {
      key = value.trim().toLowerCase();
    } else if (name === "content" && content === undefined) {
      content = value;
    }
  }
  return { key, content };
}

/**
 * The page's own preview pictures, best first, as absolute addresses
 * resolved against the page: `og:image` (its `secure_url` and `url` forms
 * first) and then `twitter:image`. Read from the `<meta>` tags of the raw
 * head in linear time whatever the page holds (a hostile head of unclosed
 * tags or quotes used to cost the square of its length). The page wrote
 * them, so the caller checks each one before handing it on.
 */
export function extractPreviewImages(html: string, pageUrl: string): string[] {
  const headEnd = html.search(/<\/head\s*>/i);
  const head = html.slice(0, headEnd >= 0 ? Math.min(headEnd, PREVIEW_SCAN_CHARS) : PREVIEW_SCAN_CHARS);
  const lower = head.toLowerCase();
  const byKey = new Map<string, string[]>();
  let close = -1;
  let at = lower.indexOf("<meta");
  while (at !== -1) {
    const after = lower[at + 5];
    if (after !== undefined && !isSpace(after) && after !== "/" && after !== ">") {
      // `<metadata>` and the like.
      at = lower.indexOf("<meta", at + 5);
      continue;
    }
    // Both searches only move forward, so the whole scan is linear. A tag
    // runs to the first ">", as the HTML tokenizer reads it.
    if (close < at) {
      close = head.indexOf(">", at);
    }
    if (close === -1) {
      break;
    }
    if (close - at <= MAX_META_TAG_CHARS) {
      const { key, content } = readMetaTag(head.slice(at + 5, close));
      if (key && content !== undefined && PREVIEW_IMAGE_KEYS.includes(key)) {
        const kept = byKey.get(key) ?? [];
        if (kept.length < MAX_PREVIEW_CANDIDATES) {
          kept.push(content);
          byKey.set(key, kept);
        }
      }
    }
    at = lower.indexOf("<meta", close + 1);
  }
  const out: string[] = [];
  for (const key of PREVIEW_IMAGE_KEYS) {
    for (const content of byKey.get(key) ?? []) {
      const value = decodeEntities(content).trim();
      // An empty content would resolve to the page itself.
      if (!value) {
        continue;
      }
      try {
        const resolved = new URL(value, pageUrl).href;
        if (!out.includes(resolved)) {
          out.push(resolved);
        }
      } catch {
        // Not an address; the next tag may be.
      }
    }
  }
  return out;
}

/** One picture in a page's content, as its `<img>` tag describes it. */
export type ContentImage = {
  /** Absolute, resolved against the page; the best of `src`, the lazy-load attributes and `srcset`. */
  src: string;
  /** The size the tag declares, or a `srcset` width, in pixels. */
  width?: number;
  height?: number;
  /** The words the tag names itself with (`alt`, `class`, `id`), for telling a logo from a photo. */
  words: string;
};

/** Content `<img>` tags read per page: the preview is near the top, so the rest is never needed. */
const MAX_CONTENT_IMAGES = 24;
/** A real `<img>` tag is short, `srcset` and all. */
const MAX_IMG_TAG_CHARS = 8_192;
/** A `srcset` candidate as wide as a large card picture, without fetching a print-size original. */
const SRCSET_TARGET_WIDTH = 1_600;

function pixels(value: string | undefined): number | undefined {
  const match = /^\s*(\d{1,5})(?:px)?\s*$/i.exec(value ?? "");
  const number = match ? Number(match[1]) : Number.NaN;
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

/**
 * The best candidate of a `srcset`: the widest at or under the target width,
 * else the narrowest over it, else the highest density.
 */
function fromSrcset(value: string): { url: string; width?: number } | undefined {
  const candidates = value
    .split(/,\s+/)
    .map((part) => part.trim().split(/\s+/))
    .filter((parts) => parts[0])
    .map(([url, descriptor]) => {
      const width = /^(\d+)w$/i.exec(descriptor ?? "")?.[1];
      const density = /^(\d+(?:\.\d+)?)x$/i.exec(descriptor ?? "")?.[1];
      return { url: url ?? "", width: width ? Number(width) : undefined, density: density ? Number(density) : 1 };
    });
  if (candidates.length === 0) {
    return undefined;
  }
  const sized = candidates.filter((candidate) => candidate.width !== undefined);
  if (sized.length > 0) {
    const under = sized.filter((candidate) => (candidate.width ?? 0) <= SRCSET_TARGET_WIDTH);
    const pick = under.length
      ? under.reduce((a, b) => ((b.width ?? 0) > (a.width ?? 0) ? b : a))
      : sized.reduce((a, b) => ((b.width ?? 0) < (a.width ?? 0) ? b : a));
    return { url: pick.url, width: pick.width };
  }
  const pick = candidates.reduce((a, b) => (b.density > a.density ? b : a));
  return { url: pick.url };
}

/**
 * The pictures of a page's content, in document order, at most 24: each
 * `<img>` tag's best address (a lazy-loaded picture's real one rather than its
 * placeholder, the right `srcset` width), resolved against the page, with the
 * size it declares and the words it names itself with. Read in linear time,
 * like the preview tags. The page wrote them, so the caller decides which, if
 * any, is a photo worth showing, and checks the address.
 */
export function extractContentImages(html: string, pageUrl: string): ContentImage[] {
  const text = html.length > PREVIEW_SCAN_CHARS * 2 ? html.slice(0, PREVIEW_SCAN_CHARS * 2) : html;
  const lower = text.toLowerCase();
  const out: ContentImage[] = [];
  let at = lower.indexOf("<img");
  while (at !== -1 && out.length < MAX_CONTENT_IMAGES) {
    const after = lower[at + 4];
    if (after !== undefined && !isSpace(after) && after !== "/" && after !== ">") {
      at = lower.indexOf("<img", at + 4);
      continue;
    }
    const close = text.indexOf(">", at);
    if (close === -1) {
      break;
    }
    if (close - at <= MAX_IMG_TAG_CHARS) {
      const attributes = new Map<string, string>();
      for (const [name, value] of readTagAttributes(text.slice(at + 4, close))) {
        if (!attributes.has(name)) {
          attributes.set(name, decodeEntities(value).trim());
        }
      }
      const lazy = ["data-src", "data-lazy-src", "data-original", "data-url"]
        .map((name) => attributes.get(name))
        .find((value) => value && !value.startsWith("data:"));
      const plain = attributes.get("src");
      const set = fromSrcset(attributes.get("srcset") || attributes.get("data-srcset") || "");
      const chosen = set?.url || lazy || (plain && !plain.startsWith("data:") ? plain : undefined);
      if (chosen) {
        try {
          const src = new URL(chosen, pageUrl).href;
          if (!out.some((image) => image.src === src)) {
            const width = pixels(attributes.get("width")) ?? (set?.url === chosen ? set.width : undefined);
            const height = pixels(attributes.get("height"));
            out.push({
              src,
              ...(width ? { width } : {}),
              ...(height ? { height } : {}),
              words: ["alt", "class", "id"].map((name) => attributes.get(name) ?? "").join(" "),
            });
          }
        } catch {
          // Not an address.
        }
      }
    }
    at = lower.indexOf("<img", close + 1);
  }
  return out;
}

export function markdownToText(markdown: string): string {
  let text = markdown;
  text = text.replace(/!\[[^\]]*]\([^)]+\)/g, "");
  text = text.replace(/\[([^\]]+)]\([^)]+\)/g, "$1");
  text = text.replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?/g, "").replace(/```/g, ""));
  text = text.replace(/`([^`]+)`/g, "$1");
  text = text.replace(/^#{1,6}\s+/gm, "");
  text = text.replace(/^\s*[-*+]\s+/gm, "");
  text = text.replace(/^\s*\d+\.\s+/gm, "");
  return normalizeWhitespace(text);
}

export function truncateText(value: string, maxChars: number): { text: string; truncated: boolean } {
  if (value.length <= maxChars) {
    return { text: value, truncated: false };
  }
  return { text: value.slice(0, maxChars), truncated: true };
}

function exceedsEstimatedHtmlNestingDepth(html: string, maxDepth: number): boolean {
  // Cheap heuristic to skip Readability+DOM parsing on pathological HTML (deep nesting => stack/memory blowups).
  // Not an HTML parser; tuned to catch attacker-controlled "<div><div>..." cases.
  const voidTags = new Set([
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "param",
    "source",
    "track",
    "wbr",
  ]);

  let depth = 0;
  const len = html.length;
  for (let i = 0; i < len; i++) {
    if (html.charCodeAt(i) !== 60) {
      continue; // '<'
    }
    const next = html.charCodeAt(i + 1);
    if (next === 33 || next === 63) {
      continue; // <! ...> or <? ...>
    }

    let j = i + 1;
    let closing = false;
    if (html.charCodeAt(j) === 47) {
      closing = true;
      j += 1;
    }

    while (j < len && html.charCodeAt(j) <= 32) {
      j += 1;
    }

    const nameStart = j;
    while (j < len) {
      const c = html.charCodeAt(j);
      const isNameChar =
        (c >= 65 && c <= 90) || // A-Z
        (c >= 97 && c <= 122) || // a-z
        (c >= 48 && c <= 57) || // 0-9
        c === 58 || // :
        c === 45; // -
      if (!isNameChar) {
        break;
      }
      j += 1;
    }

    const tagName = html.slice(nameStart, j).toLowerCase();
    if (!tagName) {
      continue;
    }

    if (closing) {
      depth = Math.max(0, depth - 1);
      continue;
    }

    if (voidTags.has(tagName)) {
      continue;
    }

    // Best-effort self-closing detection: scan a short window for "/>".
    let selfClosing = false;
    for (let k = j; k < len && k < j + 200; k++) {
      const c = html.charCodeAt(k);
      if (c === 62) {
        if (html.charCodeAt(k - 1) === 47) {
          selfClosing = true;
        }
        break;
      }
    }
    if (selfClosing) {
      continue;
    }

    depth += 1;
    if (depth > maxDepth) {
      return true;
    }
  }
  return false;
}

export async function extractBasicHtmlContent(params: {
  html: string;
  extractMode: ExtractMode;
}): Promise<{ text: string; title?: string } | null> {
  const cleanHtml = await sanitizeHtml(params.html);
  const rendered = htmlToMarkdown(cleanHtml);
  if (params.extractMode === "text") {
    const text =
      stripInvisibleUnicode(markdownToText(rendered.text)) ||
      stripInvisibleUnicode(normalizeWhitespace(stripTags(cleanHtml)));
    return text ? { text, title: rendered.title } : null;
  }
  const text = stripInvisibleUnicode(rendered.text);
  return text ? { text, title: rendered.title } : null;
}

export async function extractReadableContent(params: {
  html: string;
  url: string;
  extractMode: ExtractMode;
}): Promise<{ text: string; title?: string; images?: ContentImage[] } | null> {
  const cleanHtml = await sanitizeHtml(params.html);
  if (
    cleanHtml.length > READABILITY_MAX_HTML_CHARS ||
    exceedsEstimatedHtmlNestingDepth(cleanHtml, READABILITY_MAX_ESTIMATED_NESTING_DEPTH)
  ) {
    return null;
  }
  try {
    const { Readability, parseHTML } = await loadReadabilityDeps();
    const { document } = parseHTML(cleanHtml);
    try {
      (document as { baseURI?: string }).baseURI = params.url;
    } catch {
      // Best-effort base URI for relative links.
    }
    // Classes kept so a picture's own names (`author-avatar`, `site-logo`)
    // still tell furniture from a photo; the text drops every attribute.
    const reader = new Readability(document, { charThreshold: 0, keepClasses: true });
    const parsed = reader.parse();
    if (!parsed?.content) {
      return null;
    }
    const title = parsed.title || undefined;
    // The article's own pictures, for a page that names no preview.
    const images = extractContentImages(parsed.content, params.url);
    if (params.extractMode === "text") {
      const text = stripInvisibleUnicode(normalizeWhitespace(parsed.textContent ?? ""));
      return text ? { text, title, images } : null;
    }
    const rendered = htmlToMarkdown(parsed.content);
    const text = stripInvisibleUnicode(rendered.text);
    return text ? { text, title: title ?? rendered.title, images } : null;
  } catch {
    return null;
  }
}
