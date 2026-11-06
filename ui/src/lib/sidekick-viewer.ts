/**
 * The URL of a native viewer window (private-repo/1p/plans/sidekick/sections/24-side-panel.md,
 * "Previews").
 *
 * A preview in the Sidekick side panel is its own window: the panel opens
 * `/sidekick/view?...` with `window.open`, and the companion, instead of handing
 * that one to the default browser, makes a native window holding a web view of
 * just that item. Resize, maximise, full screen and close then come from the
 * operating system. In a plain browser with no companion the same URL opens an
 * ordinary tab, so the panel needs no second path.
 *
 * The query is the whole contract, and the shell never reads it -- it matches
 * the PATH and hands the rest over untouched. So the only rule the two sides
 * share is that the item travels as identifiers, never as a signed URL: the
 * panel builds the URL synchronously from the click and the viewer page signs
 * for itself once it has loaded. Anything else means an awaited round trip
 * between the click and the open, which is exactly what a popup blocker and a
 * new-window rule both refuse.
 *
 * Nothing here touches React or the gateway.
 */
import { LEGACY_SIDEKICK_VIEW_ROUTE, SIDEKICK_VIEW_ROUTE } from "./chat-routes";
import {
  PRESENTATION_ENV_KEYS,
  PRESENTATION_PARAM,
  SURFACE_PARAM,
  VIEWER_PRESENTATION,
  isLegacySidekickHost,
} from "./presentation";
import { sidekickPreviewFileName, type SidekickPreviewSource } from "./sidekick-preview";

/** `kind` in the query. The three shapes a preview has: a file the chat can
 *  name, a picture it already holds a URL for, and a page. */
const WORKSPACE_KIND = "workspace";
const IMAGE_KIND = "image";
const URL_KIND = "url";

export const SIDEKICK_VIEWER_KIND_PARAM = "kind";
export const SIDEKICK_VIEWER_NAME_PARAM = "name";

/** What one viewer window shows: the source its FileViewer resolves, and the
 *  name it titles itself with before anything has been fetched. */
export type SidekickViewerItem = {
  source: SidekickPreviewSource;
  name: string;
};

/**
 * The URL the panel opens, relative to the site's own origin.
 *
 * `carry` is the panel's current query: the environment identifiers and the
 * surface travel on so the viewer window wears the same face the panel does,
 * and `presentation` is replaced with the viewer's own value rather than
 * carried, because the window is a viewer and not a second panel.
 *
 * Returns null when the source names nothing to show, so a caller cannot open
 * a window onto an empty query.
 */
export function buildSidekickViewerUrl(source: SidekickPreviewSource, carry = ""): string | null {
  const params = new URLSearchParams();
  if (source.kind === "workspace") {
    if (!source.workspaceId || !source.path) return null;
    params.set(SIDEKICK_VIEWER_KIND_PARAM, WORKSPACE_KIND);
    params.set("workspaceId", source.workspaceId);
    params.set("path", source.path);
    if (source.mimeType) params.set("mime", source.mimeType);
  } else if (source.kind === "image") {
    if (!source.url) return null;
    params.set(SIDEKICK_VIEWER_KIND_PARAM, IMAGE_KIND);
    params.set("src", source.url);
  } else {
    // A page the runtime said cannot be framed never gets this far: the
    // destination rule sends it to the browser, so the viewer never opens
    // onto a card that says "open this in a new tab".
    if (!source.url || source.blocked) return null;
    params.set(SIDEKICK_VIEWER_KIND_PARAM, URL_KIND);
    params.set("src", source.url);
  }

  // The name is on the URL rather than derived on arrival so the window can
  // title itself the moment it loads, before the gateway has been asked
  // anything -- the native title bar is the only chrome a viewer window has.
  const name = sidekickPreviewFileName(source);
  if (name) params.set(SIDEKICK_VIEWER_NAME_PARAM, name);

  const carried = new URLSearchParams(carry);
  for (const key of [SURFACE_PARAM, ...PRESENTATION_ENV_KEYS]) {
    const value = carried.get(key);
    if (value) params.set(key, value);
  }
  params.set(PRESENTATION_PARAM, VIEWER_PRESENTATION);

  // An Easy Rider build opens a native viewer for its own viewer path only,
  // and sends any other to the default browser.
  const route = isLegacySidekickHost(carry) ? LEGACY_SIDEKICK_VIEW_ROUTE : SIDEKICK_VIEW_ROUTE;
  return `${route}?${params.toString()}`;
}

/**
 * Read one viewer window's query back, or null when it names nothing showable.
 *
 * A query that arrives half-built -- a workspace id with no path, an image with
 * no source, a kind nobody wrote -- is nothing rather than a guess: the window
 * says it has no file instead of opening a viewer onto an empty string.
 */
export function parseSidekickViewerQuery(search: string): SidekickViewerItem | null {
  const params = new URLSearchParams(search);
  const name = params.get(SIDEKICK_VIEWER_NAME_PARAM)?.trim() ?? "";
  const kind = params.get(SIDEKICK_VIEWER_KIND_PARAM);

  if (kind === WORKSPACE_KIND) {
    const workspaceId = params.get("workspaceId")?.trim() ?? "";
    const path = params.get("path")?.trim() ?? "";
    if (!workspaceId || !path) return null;
    const mimeType = params.get("mime")?.trim() || undefined;
    const source: SidekickPreviewSource = { kind: "workspace", workspaceId, path, mimeType };
    return { source, name: name || sidekickPreviewFileName(source) };
  }

  if (kind === IMAGE_KIND) {
    const url = params.get("src")?.trim() ?? "";
    if (!url) return null;
    const source: SidekickPreviewSource = { kind: "image", url, fileName: name || undefined };
    return { source, name: name || sidekickPreviewFileName(source) };
  }

  if (kind === URL_KIND) {
    const url = params.get("src")?.trim() ?? "";
    if (!url) return null;
    const source: SidekickPreviewSource = { kind: "url", url, title: name || undefined };
    return { source, name: name || sidekickPreviewFileName(source) };
  }

  return null;
}
