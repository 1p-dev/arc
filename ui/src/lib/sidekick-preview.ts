/**
 * What the Sidekick side panel does when someone opens a file in it
 * (planning/sidekick/SIDEBAR.md, "Previews").
 *
 * A preview is its own window: the panel opens `/sidekick/view?...` and the
 * companion turns that one path into a native window around the site's own
 * file viewer, so resize, maximise, full screen and close come from the
 * operating system. This module owns the rule -- which kinds that viewer can
 * show, which still leave for the default browser -- and the workspace-file
 * URL both the viewer window and its "Open in browser" button are built from.
 *
 * Nothing here touches React or the gateway. `useSidekickPreviewFile` owns the
 * fetching and does it through the site's own transports: the signed
 * workspace-file URL for anything that streams, the workspace download RPC for
 * anything the viewers read as bytes. It is the same pair `FilePreviewPane`
 * uses, so the panel adds no transport of its own.
 */
import { inferMimeType, isPowerPointMime, isTextMime } from "@/lib/file-mime";
import { isModelMime } from "@/lib/model-formats";

/**
 * What one viewer window was asked to show.
 *
 * `workspace` is a file the chat can name (an attachment, a generated file,
 * anything the preview pane would have opened): the viewer resolves it the way
 * the preview pane does. `image` is a picture the chat already has a URL for --
 * an inline image in a message, a generated image, an attachment with no
 * workspace reference -- which needs no resolution at all, and is an image by
 * construction because only an `<img>` produces one. `url` is a page rather
 * than a file: what `preview_url` opens in the chat's URL pane -- a hosted
 * site, a form, the noVNC view of a managed browser -- which the viewer shows
 * in that same pane, floating controls and all. `blocked` carries the
 * runtime's own finding that the page refuses to be framed, in which case the
 * only honest place for it is the default browser.
 *
 * All three travel on the viewer window's own URL as identifiers
 * (ui/src/lib/sidekick-viewer.ts), never as a signed URL, so the panel can open
 * the window synchronously from the click and let the window sign for itself.
 */
export type SidekickPreviewSource =
  | { kind: "workspace"; workspaceId: string; path: string; mimeType?: string }
  | { kind: "image"; url: string; fileName?: string }
  | { kind: "url"; url: string; title?: string; blocked?: boolean };

/** What the site's FileViewer would make of a file. `unsupported` is the
 *  "Binary file -- download to view" branch, which is no preview at all. */
export type SidekickPreviewKind =
  | "image"
  | "pdf"
  | "video"
  | "audio"
  | "model"
  | "document"
  | "text"
  | "unsupported";

/** The document kinds the site renders with a converter rather than the
 *  browser: Word through mammoth, Excel through SheetJS. PowerPoint is not
 *  here -- it streams as a LibreOffice-converted PDF, so it counts as a PDF. */
const DOCUMENT_MIMES: ReadonlySet<string> = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
]);

/** Kinds the viewer renders from a URL alone, with no bytes pulled through
 *  the gateway: the `<img>`, `<video>`, `<audio>` and PDF `<iframe>` branches
 *  of FileViewer, and the 3D viewer, which fetches the file itself. The rest
 *  need the file downloaded first. */
const STREAMS_FROM_URL: ReadonlySet<SidekickPreviewKind> = new Set<SidekickPreviewKind>([
  "image",
  "pdf",
  "video",
  "audio",
  "model",
]);

/**
 * The MIME type to judge a file by. A server that says `application/octet-stream`
 * has said nothing, so the filename wins there -- the same preference
 * `FilePreviewPane` already applies to a download result.
 */
export function sidekickPreviewMime(fileName: string, mimeType?: string): string {
  const given = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  if (given && given !== "application/octet-stream") return given;
  return inferMimeType(fileName).split(";")[0].trim().toLowerCase();
}

/** Which of the site's viewers would take this file. */
export function sidekickPreviewKind(fileName: string, mimeType?: string): SidekickPreviewKind {
  const mime = sidekickPreviewMime(fileName, mimeType);
  if (mime.startsWith("image/")) return "image";
  // A deck is previewed as its converted PDF, exactly as the preview pane does.
  if (mime === "application/pdf" || isPowerPointMime(mime)) return "pdf";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (isModelMime(mime)) return "model";
  if (DOCUMENT_MIMES.has(mime)) return "document";
  if (isTextMime(mime)) return "text";
  return "unsupported";
}

/** True when the file renders from a URL and needs no byte download. */
export function sidekickPreviewStreamsFromUrl(kind: SidekickPreviewKind): boolean {
  return STREAMS_FROM_URL.has(kind);
}

/** True when the panel must ask the runtime for a converted PDF instead of the
 *  file itself -- PowerPoint, and only PowerPoint. */
export function sidekickPreviewNeedsPdfConversion(fileName: string, mimeType?: string): boolean {
  return isPowerPointMime(sidekickPreviewMime(fileName, mimeType));
}

/**
 * The name the viewer window titles itself with.
 *
 * A URL is not always a path with a name on the end: a generated image arrives
 * as `/__jobs__/media-file?path=media/generated/cat.png`, whose last segment is
 * the route, not the file. So the query is read first (`filename`, then the
 * last segment of `path`) and the URL path only used when it says nothing.
 */
export function sidekickPreviewFileName(source: SidekickPreviewSource): string {
  if (source.kind === "workspace") return lastSegment(source.path) || source.path;
  if (source.kind === "url") return source.title || sidekickPageTitle(source.url);
  if (source.fileName) return source.fileName;
  // A pasted attachment is a data URL, which is bytes with a media type on the
  // front and no name anywhere in it. Splitting it on "/" yields "png;base64,..."
  // which is worse than saying nothing.
  if (/^data:/i.test(source.url)) return "Image";
  const [beforeHash] = source.url.split("#");
  const [pathPart, query = ""] = beforeHash.split("?");
  const params = new URLSearchParams(query);
  const named = params.get("filename");
  if (named) return lastSegment(named) || named;
  const queryPath = params.get("path");
  if (queryPath) {
    const segment = lastSegment(queryPath);
    if (segment) return segment;
  }
  return decodeSegment(lastSegment(pathPart)) || "Image";
}

/**
 * Where opening this file lands: a native viewer window, or the default browser.
 * Both go through `window.open`; only the URL differs, and the companion tells
 * them apart by the path (SIDEBAR.md, "Previews").
 *
 * An image the chat already has a URL for always gets a viewer window -- it is
 * a picture and the viewer is a picture viewer. A workspace file gets one when
 * one of the site's viewers can show it, and leaves when the only honest render
 * is "Binary file -- download to view": an archive, an installer, a font. That
 * is the "anything else keeps opening in the browser" half of the operator's
 * ruling, and it keeps the panel from claiming a file it cannot show.
 */
export function sidekickPreviewDestination(source: SidekickPreviewSource): "viewer" | "browser" {
  if (source.kind === "image") return "viewer";
  // A page the runtime found cannot be framed has nothing to show inside a
  // viewer window: the pane would draw its "open in a new tab" card, and the
  // window is that new tab, one step removed. So it goes straight to the
  // browser, where it always went.
  if (source.kind === "url") return source.blocked ? "browser" : "viewer";
  const name = sidekickPreviewFileName(source);
  return sidekickPreviewKind(name, source.mimeType) === "unsupported" ? "browser" : "viewer";
}

/**
 * The workspace-file URL the viewer streams from, downloads through, and hands
 * to the browser. Same route and same parameter names the preview pane and the
 * fullscreen file modal build; the caller signs it (`gateway.signedUrl`) before
 * it is used anywhere, because the window it opens in carries no token.
 *
 * Returns null when the gateway has no HTTP base yet, so a caller cannot open a
 * half-built URL while the connection is still coming up.
 */
export function sidekickWorkspaceFileUrl(
  httpBaseUrl: string,
  workspaceId: string,
  path: string,
  options: { preview?: "pdf"; download?: boolean; filename?: string } = {},
): string | null {
  if (!httpBaseUrl || !workspaceId || !path) return null;
  let url: URL;
  try {
    url = new URL("/__jobs__/workspace-file", httpBaseUrl);
  } catch {
    return null;
  }
  url.searchParams.set("workspaceId", workspaceId);
  url.searchParams.set("path", path);
  if (options.preview) url.searchParams.set("preview", options.preview);
  if (options.download) url.searchParams.set("download", "1");
  if (options.filename) url.searchParams.set("filename", options.filename);
  return url.toString();
}

/**
 * What the agent's own preview intent comes to in the panel: the right-panel
 * state reduced to one source and one key. The key names the intent, so a
 * watcher opens a window when it changes and not on every render; the source
 * is what `sidekickPreviewDestination` then routes. Null while the pane would be
 * showing something else, or nothing.
 */
export function sidekickAgentPreview(panel: {
  tool: string | null;
  previewTarget: { workspaceId: string; path: string } | null;
  previewUrl: string | null;
  previewUrlBlock: { reason: string } | null;
}): { key: string; source: SidekickPreviewSource } | null {
  if (panel.tool === "preview" && panel.previewTarget) {
    const { workspaceId, path } = panel.previewTarget;
    return {
      key: `file\u0000${workspaceId}\u0000${path}`,
      source: { kind: "workspace", workspaceId, path },
    };
  }
  if (panel.tool === "url-preview" && panel.previewUrl) {
    return {
      key: `url\u0000${panel.previewUrl}`,
      source: { kind: "url", url: panel.previewUrl, blocked: panel.previewUrlBlock !== null },
    };
  }
  return null;
}

/** The noVNC route of a managed browser session, as the URL pane knows it. */
const BROWSER_LOGIN_PATH = /\/v1\/browser-login\/[A-Za-z0-9_-]+(?:\/|$)/;

/**
 * What a viewer window titles itself with for a page. A managed browser
 * session is "Browser", which is what the person was told to expect
 * (browser-login: "the secure browser window"); anything else is its host,
 * which is the one thing a URL says about itself at a glance.
 */
export function sidekickPageTitle(url: string): string {
  if (BROWSER_LOGIN_PATH.test(url)) return "Browser";
  try {
    const host = new URL(url, "https://player-one.invalid").hostname;
    if (host && host !== "player-one.invalid") return host;
  } catch {
    // Not a URL at all: fall through to the plain word.
  }
  return "Preview";
}

function lastSegment(value: string): string {
  const parts = value.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] ?? "";
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
