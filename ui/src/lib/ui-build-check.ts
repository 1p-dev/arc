/**
 * Detects when the runtime is serving a newer UI build than the one this tab
 * is running. After a runtime restart (e.g. a deploy), the served index.html
 * references freshly hashed /assets/ files; the tab still runs the old bundle
 * until it reloads, which is how stale-UI bugs appear right after an update.
 *
 * Strategy: snapshot the hashed /assets/ references from the static document
 * at boot, then on demand re-fetch index.html from the page origin (the
 * runtime serves it with Cache-Control: no-store) and compare the reference
 * sets. Branding rewrites (sendIndexHtml) never touch /assets/ tags, so any
 * difference means a new UI build is being served.
 *
 * In dev (Vite) the document has no /assets/ references, so the check is
 * inert and never offers a reload.
 */

/**
 * Each reference from its `/assets/` on, without the host: the runtime may point the same build's files at a UI
 * asset origin or back at itself between two loads (runtime/src/gateway/control-ui-asset-origin-check.ts), and a
 * change of host alone is not a new build.
 */
function collectAssetRefs(doc: Document): string[] {
  const refs = new Set<string>();
  for (const el of Array.from(doc.querySelectorAll("script[src], link[href]"))) {
    const value = el.getAttribute("src") ?? el.getAttribute("href") ?? "";
    const at = value.indexOf("/assets/");
    if (at >= 0) refs.add(value.slice(at));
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
 * The three honest outcomes of the probe.
 *
 * `unknown` exists because the probe used to collapse "I could not tell" into
 * "fresh". That answer is wrong in exactly the situation it matters: a runtime
 * busy enough to time out a 5s request for `/` is also a runtime that has just
 * been rolled, so the tab most likely IS stale and the operator was told
 * nothing. Callers must treat `unknown` as doubt, not as an all-clear.
 */
export type UiBuildStatus = "stale" | "fresh" | "unknown";

/**
 * Asks the runtime which UI build it is currently serving and compares it to
 * the build this tab loaded.
 *
 * `fresh` is reported only when the comparison actually succeeded, or when the
 * check is inert (a dev server has no hashed assets to compare). Every other
 * dead end -- fetch failure, timeout, non-OK status, non-HTML body, an HTML
 * body with no asset refs -- is `unknown`.
 */
export async function probeUiBuild(): Promise<UiBuildStatus> {
  if (knownStale) return "stale";
  // Dev server: nothing hashed to compare, so this is a settled "no reload to
  // offer" rather than a failed probe.
  if (bootAssetRefs.length === 0) return "fresh";
  try {
    const res = await fetch("/", {
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return "unknown";
    if (!(res.headers.get("content-type") ?? "").includes("text/html")) return "unknown";
    const served = collectAssetRefs(
      new DOMParser().parseFromString(await res.text(), "text/html"),
    );
    if (served.length === 0) return "unknown";
    knownStale = served.join("\n") !== bootAssetRefs.join("\n");
    return knownStale ? "stale" : "fresh";
  } catch {
    return "unknown";
  }
}
