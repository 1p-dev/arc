/**
 * What the Easy Rider side panel does when someone opens a file in it
 * (planning/easy-rider/SIDEBAR.md, "Previews").
 *
 * The panel's web view is allowed exactly one destination, its own page, so
 * every preview used to leave for the default browser. The operator asked for
 * the ordinary ones to stay in the panel: an image, a PDF, a document the site
 * can already render, shown in an overlay over the panel rather than handed
 * away. This module owns the rule -- which kinds the overlay can show, which
 * still leave -- and the workspace-file URL the overlay's "Open in browser"
 * button hands to `window.open`.
 *
 * Nothing here touches React or the gateway. The overlay next door owns the
 * fetching and does it through the site's own transports: the signed
 * workspace-file URL for anything that streams, the workspace download RPC for
 * anything the viewers read as bytes. It is the same pair `FilePreviewPane`
 * uses, so the panel adds no transport of its own.
 */
import { inferMimeType, isPowerPointMime, isTextMime } from "@/lib/file-mime";

/**
 * What the overlay was asked to show.
 *
 * `workspace` is a file the chat can name (an attachment, a generated file,
 * anything the preview pane would have opened): the overlay resolves it the
 * way the preview pane does. `image` is a picture the chat already has a URL
 * for -- an inline image in a message, a generated image, an attachment with
 * no workspace reference -- which needs no resolution at all, and is an image
 * by construction because only an `<img>` produces one.
 */
export type RiderPreviewSource =
  | { kind: "workspace"; workspaceId: string; path: string; mimeType?: string }
  | { kind: "image"; url: string; fileName?: string };

/** What the site's FileViewer would make of a file. `unsupported` is the
 *  "Binary file -- download to view" branch, which is no preview at all. */
export type RiderPreviewKind =
  | "image"
  | "pdf"
  | "video"
  | "audio"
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

/** Kinds whose viewer renders from a URL alone, with no bytes pulled through
 *  the gateway: the `<img>`, `<video>`, `<audio>` and PDF `<iframe>` branches
 *  of FileViewer. The rest need the file downloaded first. */
const STREAMS_FROM_URL: ReadonlySet<RiderPreviewKind> = new Set<RiderPreviewKind>([
  "image",
  "pdf",
  "video",
  "audio",
]);

/**
 * The MIME type to judge a file by. A server that says `application/octet-stream`
 * has said nothing, so the filename wins there -- the same preference
 * `FilePreviewPane` and `WorkspaceFileModal` already apply to a download result.
 */
export function riderPreviewMime(fileName: string, mimeType?: string): string {
  const given = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  if (given && given !== "application/octet-stream") return given;
  return inferMimeType(fileName).split(";")[0].trim().toLowerCase();
}

/** Which of the site's viewers would take this file. */
export function riderPreviewKind(fileName: string, mimeType?: string): RiderPreviewKind {
  const mime = riderPreviewMime(fileName, mimeType);
  if (mime.startsWith("image/")) return "image";
  // A deck is previewed as its converted PDF, exactly as the preview pane does.
  if (mime === "application/pdf" || isPowerPointMime(mime)) return "pdf";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (DOCUMENT_MIMES.has(mime)) return "document";
  if (isTextMime(mime)) return "text";
  return "unsupported";
}

/** True when the file renders from a URL and needs no byte download. */
export function riderPreviewStreamsFromUrl(kind: RiderPreviewKind): boolean {
  return STREAMS_FROM_URL.has(kind);
}

/** True when the panel must ask the runtime for a converted PDF instead of the
 *  file itself -- PowerPoint, and only PowerPoint. */
export function riderPreviewNeedsPdfConversion(fileName: string, mimeType?: string): boolean {
  return isPowerPointMime(riderPreviewMime(fileName, mimeType));
}

/**
 * The name shown at the top of the overlay.
 *
 * A URL is not always a path with a name on the end: a generated image arrives
 * as `/__jobs__/media-file?path=media/generated/cat.png`, whose last segment is
 * the route, not the file. So the query is read first (`filename`, then the
 * last segment of `path`) and the URL path only used when it says nothing.
 */
export function riderPreviewFileName(source: RiderPreviewSource): string {
  if (source.kind === "workspace") return lastSegment(source.path) || source.path;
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
 * Where opening this file lands: the panel's own overlay, or the default
 * browser through `window.open(url, "_blank")`.
 *
 * An image the chat already has a URL for always stays in the panel -- it is a
 * picture and the overlay is a picture viewer. A workspace file stays when one
 * of the site's viewers can show it, and leaves when the only honest render is
 * "Binary file -- download to view": an archive, an installer, a font. That is
 * the "anything else keeps opening in the browser" half of the operator's
 * ruling, and it keeps the panel from claiming a file it cannot show.
 */
export function riderPreviewDestination(source: RiderPreviewSource): "overlay" | "browser" {
  if (source.kind === "image") return "overlay";
  const name = riderPreviewFileName(source);
  return riderPreviewKind(name, source.mimeType) === "unsupported" ? "browser" : "overlay";
}

/**
 * The workspace-file URL the overlay streams from, downloads through, and hands
 * to the browser. Same route and same parameter names the preview pane and the
 * fullscreen file modal build; the caller signs it (`gateway.signedUrl`) before
 * it is used anywhere, because the browser window it opens in carries no token.
 *
 * Returns null when the gateway has no HTTP base yet, so a caller cannot open a
 * half-built URL while the connection is still coming up.
 */
export function riderWorkspaceFileUrl(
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
