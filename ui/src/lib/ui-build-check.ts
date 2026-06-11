/**
 * Detects when the gateway is serving a newer UI build than the one this tab
 * is running. After a gateway restart (e.g. a deploy), the served index.html
 * references freshly hashed /assets/ files; the tab still runs the old bundle
 * until it reloads, which is how stale-UI bugs appear right after an update.
 *
 * Strategy: snapshot the hashed /assets/ references from the static document
 * at boot, then on demand re-fetch index.html from the page origin (the
 * gateway serves it with Cache-Control: no-store) and compare the reference
 * sets. Branding rewrites (sendIndexHtml) never touch /assets/ tags, so any
 * difference means a new UI build is being served.
 *
 * In dev (Vite) the document has no /assets/ references, so the check is
 * inert and never offers a reload.
 */

function collectAssetRefs(doc: Document): string[] {
  const refs = new Set<string>();
  for (const el of Array.from(doc.querySelectorAll("script[src], link[href]"))) {
    const value = el.getAttribute("src") ?? el.getAttribute("href") ?? "";
    if (value.includes("/assets/")) refs.add(value);
  }
  return Array.from(refs).sort();
}

// Captured while the entry bundle evaluates, before React mounts and before
// any lazy chunk injects extra modulepreload links into <head>.
const bootAssetRefs = collectAssetRefs(document);

let knownStale = false;

/** Last confirmed result, for rendering without re-probing. Sticky: once the
 *  tab is known stale it stays stale until a reload swaps the bundle. */
export function uiBuildKnownStale(): boolean {
  return knownStale;
}

/**
 * Asks the gateway which UI build it is currently serving and compares it to
 * the build this tab loaded. Resolves false on any doubt (dev server, fetch
 * failure, non-HTML response) so callers never offer a pointless reload.
 */
export async function checkUiBuildStale(): Promise<boolean> {
  if (knownStale) return true;
  if (bootAssetRefs.length === 0) return false;
  try {
    const res = await fetch("/", {
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return false;
    if (!(res.headers.get("content-type") ?? "").includes("text/html")) return false;
    const served = collectAssetRefs(
      new DOMParser().parseFromString(await res.text(), "text/html"),
    );
    if (served.length === 0) return false;
    knownStale = served.join("\n") !== bootAssetRefs.join("\n");
    return knownStale;
  } catch {
    return false;
  }
}
