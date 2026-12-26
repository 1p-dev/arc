import { classifyMarkdownLink } from "./resolveMarkdownLink";

/**
 * An HTML file previewed in a tab is drawn from its text (a sandboxed srcdoc
 * frame), so its own stylesheets, scripts and pictures (`style.css`,
 * `main.js`, `img/a.png`) resolved against Player One's page address and failed, and
 * the page showed bare (operator, 2026-10-13). This points each relative
 * reference at the workspace file it names, through the same signed links a
 * Markdown file's images use, before the page is drawn. The frame stays
 * sandboxed: the page's scripts run with no access to Player One.
 *
 * What it does not reach: references made at run time (a script's `fetch`, a
 * module's `import`) and those inside a stylesheet (`url()`, `@import`), which
 * resolve against the stylesheet's own address.
 */

/** The attributes that load something, by element. A link to another page (`a href`) is not one. */
const ASSET_ATTRIBUTES: ReadonlyArray<[selector: string, attribute: string]> = [
  ["link[href]", "href"],
  ["script[src]", "src"],
  ["img[src]", "src"],
  ["source[src]", "src"],
  ["video[src]", "src"],
  ["video[poster]", "poster"],
  ["audio[src]", "src"],
  ["track[src]", "src"],
  ["input[type='image'][src]", "src"],
];

const SRCSET_SELECTOR = "img[srcset], source[srcset]";

/**
 * Visit every non-empty attribute that loads something: the ASSET_ATTRIBUTES first, then each srcset (as "srcset").
 * rewriteHtmlAssets and htmlAssetPaths both walk the page here, so the files a page is said to load are exactly the
 * ones the rewrite points at the workspace.
 */
function eachAssetAttribute(doc: Document, visit: (element: Element, attribute: string, value: string) => void): void {
  for (const [selector, attribute] of ASSET_ATTRIBUTES) {
    for (const element of Array.from(doc.querySelectorAll(selector))) {
      const value = element.getAttribute(attribute);
      if (value) visit(element, attribute, value);
    }
  }
  for (const element of Array.from(doc.querySelectorAll(SRCSET_SELECTOR))) {
    const value = element.getAttribute("srcset");
    if (value) visit(element, "srcset", value);
  }
}

/** A srcset's candidates, each as its address and what follows it (`2x`, `480w`). */
function srcsetCandidates(value: string): Array<[ref: string, descriptor: string[]]> {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((candidate): [string, string[]] => {
      const [ref, ...descriptor] = candidate.split(/\s+/);
      return [ref, descriptor];
    });
}

// Naming the files a page loads (the tab's change events) and pointing them at the workspace (its frame) read the same
// text, so it is parsed once and the result kept; the rewrite works on a copy. A few are kept, the open tabs' pages.
const KEPT_PAGES = 4;
const parsedPages = new Map<string, Document>();

function parsedPage(html: string): Document | null {
  if (typeof DOMParser === "undefined") return null;
  const kept = parsedPages.get(html);
  if (kept) {
    parsedPages.delete(html);
    parsedPages.set(html, kept);
    return kept;
  }
  const doc = new DOMParser().parseFromString(html, "text/html");
  parsedPages.set(html, doc);
  if (parsedPages.size > KEPT_PAGES) parsedPages.delete(parsedPages.keys().next().value as string);
  return doc;
}

/** What a page loads, as its HTML writes it. */
export function htmlAssetRefs(html: string): string[] {
  const refs: string[] = [];
  const doc = parsedPage(html);
  if (!doc) return refs;
  eachAssetAttribute(doc, (_element, attribute, value) => {
    if (attribute === "srcset") refs.push(...srcsetCandidates(value).map(([ref]) => ref));
    else refs.push(value);
  });
  return refs;
}

/**
 * The workspace files a page loads, as workspace paths: the ones `rewriteHtmlAssets` would point at the workspace. The
 * file tab redraws the page when one of these changes, and for no other file beside it.
 */
export function htmlAssetPaths(html: string, baseDir: string): Set<string> {
  const paths = new Set<string>();
  for (const ref of htmlAssetRefs(html)) {
    const link = classifyMarkdownLink(baseDir, ref);
    if (link?.kind === "workspace") paths.add(link.path);
  }
  return paths;
}

export async function rewriteHtmlAssets(
  html: string,
  baseDir: string,
  resolveAssetUrl: (path: string) => Promise<string>,
): Promise<string> {
  const page = parsedPage(html);
  if (!page) return html;
  const doc = page.cloneNode(true) as Document;
  const resolved = new Map<string, Promise<string | null>>();
  const resolve = (raw: string): Promise<string | null> => {
    const link = classifyMarkdownLink(baseDir, raw);
    if (link?.kind !== "workspace") return Promise.resolve(null);
    let pending = resolved.get(link.path);
    if (!pending) {
      pending = resolveAssetUrl(link.path).catch(() => null);
      resolved.set(link.path, pending);
    }
    return pending.then((url) => (url ? `${url}${link.hash}` : null));
  };

  const jobs: Promise<void>[] = [];
  let changed = false;
  eachAssetAttribute(doc, (element, attribute, value) => {
    if (attribute === "srcset") {
      jobs.push(
        Promise.all(
          srcsetCandidates(value).map(async ([ref, descriptor]) => {
            const url = await resolve(ref);
            if (url) changed = true;
            return [url ?? ref, ...descriptor].join(" ");
          }),
        ).then((parts) => element.setAttribute("srcset", parts.join(", "))),
      );
      return;
    }
    jobs.push(
      resolve(value).then((url) => {
        if (!url) return;
        element.setAttribute(attribute, url);
        changed = true;
      }),
    );
  });
  if (jobs.length === 0) return html;
  await Promise.all(jobs);
  // Nothing pointed anywhere new: the page goes out exactly as written.
  if (!changed) return html;
  const doctype = /^\s*<!doctype/i.test(html) ? "<!DOCTYPE html>\n" : "";
  return `${doctype}${doc.documentElement.outerHTML}`;
}
