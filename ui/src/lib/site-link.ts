import type { WorkspaceOpenTarget } from "@/lib/workspace-link";

/**
 * Links in a reply that point at the runtime's own paths on this site (`/__files__/<mount>/`, `/__jobs__/...`,
 * `/__avatars__/...`). They are not pages of the app, so the app's router must never take them: a `/__files__/`
 * link the agent gave as "the preview link" went to the app's "page not found" and replaced the chat (operator,
 * 2026-10-13). A hosted site opens as a tab beside the chat, a workspace file as a file tab, and anything else in a
 * new browser tab (`markdown.tsx`).
 */

const RUNTIME_PATH = /^\/__[a-z0-9-]+__(?:[/?#]|$)/i;

/** Stands in for this site when a relative path is resolved, so `..` and `%2e` are settled the way the runtime settles them. */
const SAME_SITE = "http://same-site.invalid";

/** A runtime path on this site, from a relative link or an absolute one on the page's or the gateway's origin; else null. */
export function sitePathOf(href: string, origins: readonly string[]): string | null {
  const value = href.trim();
  if (!value || value.startsWith("//") || value.includes("\\")) return null;
  let parsed: URL;
  try {
    parsed = value.startsWith("/") ? new URL(value, SAME_SITE) : new URL(value);
  } catch {
    return null;
  }
  const onThisSite = value.startsWith("/")
    ? parsed.origin === SAME_SITE
    : (parsed.protocol === "https:" || parsed.protocol === "http:") && origins.includes(parsed.origin);
  if (!onThisSite) return null;
  const path = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  return RUNTIME_PATH.test(path) ? path : null;
}

/**
 * A hosting mount's page (`/__files__/<mount>/`, a folder in it, or an `.html` file): it opens as a tab beside the
 * chat. Other files under `/__files__/` are downloads and served files (`serve_file`, a backup export): a tab's frame
 * cannot download them, so they open in a new browser tab.
 */
export function isHostedSitePath(path: string): boolean {
  const match = /^\/__files__\/[^/?#]+(\/[^?#]*)?(?:[?#]|$)/.exec(path);
  if (!match) return false;
  const rest = match[1] ?? "";
  const last = rest.split("/").pop() ?? "";
  return rest === "" || rest.endsWith("/") || /\.html?$/i.test(last) || !last.includes(".");
}

/** `/__jobs__/workspace-file?workspaceId=&path=` as the workspace file it names, so it opens as a file tab. */
export function workspaceFileTargetOf(path: string): WorkspaceOpenTarget | null {
  if (!path.startsWith("/__jobs__/workspace-file?")) return null;
  const params = new URLSearchParams(path.slice(path.indexOf("?") + 1).split("#")[0]);
  const workspaceId = params.get("workspaceId")?.trim();
  const filePath = params.get("path")?.trim();
  return workspaceId && filePath ? { workspaceId, path: filePath } : null;
}
