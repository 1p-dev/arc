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

export async function rewriteHtmlAssets(
  html: string,
  baseDir: string,
  resolveAssetUrl: (path: string) => Promise<string>,
): Promise<string> {
  if (typeof DOMParser === "undefined") return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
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
  for (const [selector, attribute] of ASSET_ATTRIBUTES) {
    for (const element of Array.from(doc.querySelectorAll(selector))) {
      const value = element.getAttribute(attribute);
      if (!value) continue;
      jobs.push(
        resolve(value).then((url) => {
          if (!url) return;
          element.setAttribute(attribute, url);
          changed = true;
        }),
      );
    }
  }
  for (const element of Array.from(doc.querySelectorAll(SRCSET_SELECTOR))) {
    const value = element.getAttribute("srcset");
    if (!value) continue;
    const candidates = value.split(",").map((part) => part.trim()).filter(Boolean);
    jobs.push(
      Promise.all(
        candidates.map(async (candidate) => {
          const [ref, ...descriptor] = candidate.split(/\s+/);
          const url = await resolve(ref);
          if (url) changed = true;
          return [url ?? ref, ...descriptor].join(" ");
        }),
      ).then((parts) => element.setAttribute("srcset", parts.join(", "))),
    );
  }
  if (jobs.length === 0) return html;
  await Promise.all(jobs);
  // Nothing pointed anywhere new: the page goes out exactly as written.
  if (!changed) return html;
  const doctype = /^\s*<!doctype/i.test(html) ? "<!DOCTYPE html>\n" : "";
  return `${doctype}${doc.documentElement.outerHTML}`;
}
