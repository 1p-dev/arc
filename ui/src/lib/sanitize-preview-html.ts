import DOMPurify from "dompurify";
import { isAllowedLinkHref } from "@/lib/link-allow-list";

/**
 * Strict HTML allowlist sanitizer for document previews (SheetJS spreadsheets
 * and mammoth Word documents) rendered inside the Control UI origin.
 *
 * Uses DOMPurify with an explicit document/table tag and attribute allowlist,
 * plus per-attribute URI checks so embedded Word raster images and safe
 * external links continue to work while scripts, event handlers, forms,
 * iframes, styles, SVG/MathML, and dangerous URIs are stripped.
 */

const PREVIEW_ALLOWED_TAGS = [
  "a",
  "abbr",
  "b",
  "blockquote",
  "br",
  "caption",
  "code",
  "col",
  "colgroup",
  "dd",
  "del",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "img",
  "ins",
  "kbd",
  "li",
  "mark",
  "ol",
  "p",
  "pre",
  "q",
  "s",
  "section",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "u",
  "ul",
];

const PREVIEW_ALLOWED_ATTR = [
  "href",
  "src",
  "alt",
  "title",
  "colspan",
  "rowspan",
  "scope",
  "headers",
  "width",
  "height",
  "start",
  "type",
  "target",
  "rel",
];

const PREVIEW_FORBID_TAGS = [
  "script",
  "style",
  "iframe",
  "form",
  "input",
  "button",
  "textarea",
  "select",
  "option",
  "object",
  "embed",
  "svg",
  "math",
  "meta",
  "link",
  "base",
  "template",
  "noscript",
];

const PREVIEW_FORBID_ATTR = ["style", "formaction", "srcdoc", "xlink:href"];

/** Only raster image data URLs (never SVG or HTML) are permitted on preview `<img>` elements. */
const RASTER_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,[A-Za-z0-9+/=\s]+$/i;

/** In-document anchor links (e.g. mammoth footnotes). */
const FRAGMENT_HREF_RE = /^#[A-Za-z0-9_.:-]+$/;

function isSafePreviewHref(raw: string): boolean {
  const href = raw.trim();
  if (!href) return false;
  if (FRAGMENT_HREF_RE.test(href)) return true;
  // Never let an untrusted document link into internal Control UI paths or workspace:// routes.
  if (href.startsWith("/") || href.toLowerCase().startsWith("workspace://")) return false;
  return isAllowedLinkHref(href);
}

type PurifierInstance = ReturnType<typeof DOMPurify>;

let cachedWindow: Window | undefined;
let cachedPurifier: PurifierInstance | undefined;

function getPurifier(): PurifierInstance {
  if (typeof window === "undefined") {
    throw new Error("sanitizePreviewHtml requires a DOM window");
  }
  if (cachedPurifier && cachedWindow === window) {
    return cachedPurifier;
  }
  const purifier = DOMPurify(window);
  purifier.addHook("afterSanitizeAttributes", (node) => {
    if (!(node instanceof Element)) return;
    const tag = node.tagName.toLowerCase();

    if (tag === "a") {
      const href = node.getAttribute("href");
      if (href === null || !isSafePreviewHref(href)) {
        node.removeAttribute("href");
        node.removeAttribute("target");
        node.removeAttribute("rel");
      } else if (FRAGMENT_HREF_RE.test(href.trim())) {
        node.removeAttribute("target");
        node.removeAttribute("rel");
      } else {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      }
    } else if (node.hasAttribute("href")) {
      node.removeAttribute("href");
    }

    if (tag === "img") {
      const src = node.getAttribute("src");
      if (src === null || !RASTER_DATA_IMAGE_RE.test(src.trim())) {
        node.removeAttribute("src");
      }
    } else if (node.hasAttribute("src")) {
      node.removeAttribute("src");
    }
  });
  cachedWindow = window;
  cachedPurifier = purifier;
  return purifier;
}

export function sanitizePreviewHtml(rawHtml: string): string {
  if (!rawHtml) return "";
  const purifier = getPurifier();
  return purifier.sanitize(rawHtml, {
    ALLOWED_TAGS: PREVIEW_ALLOWED_TAGS,
    ALLOWED_ATTR: PREVIEW_ALLOWED_ATTR,
    FORBID_TAGS: PREVIEW_FORBID_TAGS,
    FORBID_ATTR: PREVIEW_FORBID_ATTR,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    WHOLE_DOCUMENT: false,
    RETURN_TRUSTED_TYPE: false,
  });
}
