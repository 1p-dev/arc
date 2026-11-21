import { LEGACY_SIDEKICK_ROUTE } from "../canon/legacy-names.js";
import { isReadHttpMethod } from "./control-ui-http-utils.js";

export type ControlUiRequestClassification =
  | { kind: "not-control-ui" }
  | { kind: "not-found" }
  | { kind: "redirect"; location: string }
  | { kind: "serve" };

const ROOT_MOUNTED_GATEWAY_PROBE_PATHS = new Set(["/health", "/healthz", "/ready", "/readyz"]);
const ROOT_MOUNTED_NON_UI_PREFIXES = ["/api", "/oauth", "/plugins"] as const;

function isRootMountedNonUiPath(pathname: string): boolean {
  return ROOT_MOUNTED_NON_UI_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export function classifyControlUiRequest(params: {
  basePath: string;
  pathname: string;
  search: string;
  method: string | undefined;
}): ControlUiRequestClassification {
  const { basePath, pathname, search, method } = params;
  if (!basePath) {
    if (pathname === "/ui" || pathname.startsWith("/ui/")) {
      return { kind: "not-found" };
    }
    // Keep core probe routes outside the root-mounted SPA catch-all so the
    // runtime probe handler can answer them even when the Control UI owns `/`.
    if (ROOT_MOUNTED_GATEWAY_PROBE_PATHS.has(pathname)) {
      return { kind: "not-control-ui" };
    }
    // Keep non-UI HTTP namespaces outside the root-mounted Control UI SPA
    // fallback so unmatched endpoints retain the runtime's plain 404 response.
    if (isRootMountedNonUiPath(pathname)) {
      return { kind: "not-control-ui" };
    }
    if (!isReadHttpMethod(method)) {
      return { kind: "not-control-ui" };
    }
    return { kind: "serve" };
  }

  if (!pathname.startsWith(`${basePath}/`) && pathname !== basePath) {
    return { kind: "not-control-ui" };
  }
  if (!isReadHttpMethod(method)) {
    return { kind: "not-control-ui" };
  }
  if (pathname === basePath) {
    return { kind: "redirect", location: `${basePath}/${search}` };
  }
  return { kind: "serve" };
}

/**
 * The Sidekick presentations: `?presentation=compact` on a chat route
 * (`/chat`, `/chat/<agentId>`, `/chat/<sessionPath>`), which the companion's
 * chat windows and the extension load with the shell hidden, and
 * `?presentation=sidebar` on the panel's own page (`/sidekick`, `/sidekick/<agentId>`,
 * `/sidekick/<agentId>/<sessionId>`), which the companion's side panel loads, and
 * `?presentation=viewer` on `/sidekick/view`, one file in a native viewer window
 * (private-repo/1p/plans/sidekick/sections/24-side-panel.md, "Previews"). Each flag belongs to its own
 * base: the sidebar flag on `/chat`, or the compact flag on `/sidekick`, is
 * nobody's.
 *
 * The web UI owns the same rule in `ui/src/lib/presentation.ts` and decides
 * what the page renders; this copy exists because the gateway must answer the
 * document request with the right `frame-ancestors` before any JavaScript runs.
 * Keep the two in step: they are one contract split by the wire.
 *
 * The route table is exported because a third reader needs it: the UI image
 * serves the SPA from nginx on k8s tenants, where no gateway is in the path,
 * and runtime/scripts/generate-ui-nginx-policy.ts turns this table into the
 * nginx `map` that image uses. Generated from here rather than transcribed, so
 * a new presentation route reaches the tenant image by editing this array.
 *
 * An Easy Rider build, still installed while Sidekick waits for its signing
 * keys, loads the panel and the viewer under their old base, `/rider`
 * (operator ruling 45). Those two routes are framed the same way.
 */
export const SIDEKICK_PRESENTATION_ROUTES = [
  { presentation: "compact", base: "/chat" },
  { presentation: "sidebar", base: "/sidekick" },
  { presentation: "viewer", base: "/sidekick/view" },
  { presentation: "sidebar", base: LEGACY_SIDEKICK_ROUTE },
  { presentation: "viewer", base: `${LEGACY_SIDEKICK_ROUTE}/view` },
] as const;

/**
 * The first path segments the web UI has a page under: every top-level route
 * in ui/src/App.tsx, plus the legacy paths of ui/src/lib/legacy-routes.ts,
 * which redirect into Admin and have to keep loading the app to do it.
 *
 * Both servers that serve the UI read this to tell a page from a path nothing
 * resolves (#9): the gateway's SPA fallback in control-ui.ts, and the UI
 * image's nginx through runtime/scripts/generate-ui-nginx-policy.ts, which
 * turns it into a `map`. A path whose first segment is one of these gets the
 * app shell with 200, and the app's router decides the rest; any other path
 * gets the same shell with 404, so a person still sees the in-app NotFound
 * page while a caller checking the status code learns that nothing was
 * delivered.
 *
 * Only the first segment is compared. A deeper path nothing resolves under a
 * real route, such as `/admin/no-such-page` or a deleted workspace's id under
 * `/workspaces`, still gets the shell with 200, and the app renders its
 * NotFound page for it. Telling those apart would take the app's whole route
 * table, and its data, in both servers.
 *
 * The UI cannot import this file (its build type-checks ui/ alone), so
 * ui/src/test/known-ui-routes.test.tsx walks the app's own route table and
 * the legacy map and fails when the two disagree in either direction. A new
 * top-level route lands here in the same change, or that test goes red.
 *
 * Lowercase, because React Router matches route paths case-insensitively and
 * `isKnownUiRoutePath` folds case to match it.
 */
export const KNOWN_UI_ROUTE_PREFIXES = [
  // ui/src/App.tsx
  "/activity",
  "/admin",
  "/agents",
  // An Arc app placed as a page: /apps/arc/:name (the app itself is framed from /__files__/app_<instance>/).
  "/apps",
  "/automations",
  "/chat",
  "/connect-device",
  "/cron",
  "/dashboard",
  "/debug",
  "/jobs",
  "/login",
  "/manage",
  "/new-chat",
  "/project",
  "/projects",
  // A read-only copy's way in for people signed in to this instance (sharing/readonly/signin.ts).
  "/read",
  LEGACY_SIDEKICK_ROUTE,
  "/search",
  "/sidekick",
  "/test-bootstrap",
  "/test-voice",
  "/trash",
  "/workspaces",
  // ui/src/lib/legacy-routes.ts, top-level paths that moved into Admin
  "/backups",
  "/devices",
  "/settings",
  "/skills",
  "/usage",
  "/voice",
] as const;

/**
 * The kinds of file the UI bundle is made of. A path ending in one of these is
 * a request for a file wherever it sits, under a known route too, so when no
 * file answers it both servers send a plain 404 and never the app shell: a
 * missing script or stylesheet must not come back as HTML. This is the
 * gateway's list of static asset extensions from before #9, with the bundle's
 * other kinds of file added. `.map` is an internet domain as well; it stays
 * here, as it was before #9, so a missing source map never comes back as HTML.
 *
 * `.html` and `.htm` are deliberately absent, here and below. A real HTML file
 * is served before this is consulted, and a missing one falls to the app's
 * router like any other page path. Dotted page paths such as
 * `/agents/jane.doe` or `/settings/v1.2` are unaffected, because their
 * extension is not listed.
 */
export const ASSET_FILE_EXTENSIONS = [
  ".js",
  ".mjs",
  ".css",
  ".map",
  ".json",
  ".webmanifest",
  ".wasm",
  ".xml",
  ".txt",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".ico",
  ".bmp",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
] as const;

/**
 * Documents, archives and media a person downloads. Outside the known routes,
 * a path ending in one of these is a broken download link, and both servers
 * answer it with a plain 404 rather than the app shell, so it cannot look
 * delivered (#9).
 *
 * Under a known route these are not read as files, because the last segment
 * there is often a name the app did not choose. A chat route ends in the peer
 * of its session key, and several of these extensions are also internet
 * domains (`.md`, `.zip`, `.mov`): an email from jane@clinic.md is the chat
 * `/chat/agent/main/email/default/direct/jane%40clinic.md`. The Sidekick and
 * Rider routes carry the same keys, and others carry workspace, flow and
 * memory names. Such a path gets the shell with 200 and the app's router
 * decides, as it did before #9.
 */
export const DOWNLOAD_FILE_EXTENSIONS = [
  // Documents and data.
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".odt",
  ".ods",
  ".odp",
  ".rtf",
  ".csv",
  ".tsv",
  ".md",
  ".epub",
  ".ics",
  ".vcf",
  ".eml",
  ".yaml",
  ".yml",
  ".log",
  // Archives.
  ".zip",
  ".gz",
  ".tgz",
  ".tar",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  // Audio and video.
  ".mp3",
  ".wav",
  ".ogg",
  ".oga",
  ".m4a",
  ".aac",
  ".flac",
  ".opus",
  ".weba",
  ".mp4",
  ".m4v",
  ".mov",
  ".webm",
  ".mkv",
  ".avi",
  ".ogv",
  // Pictures from a camera or a scanner.
  ".heic",
  ".tif",
  ".tiff",
] as const;

const KNOWN_UI_ROUTE_PREFIX_SET: ReadonlySet<string> = new Set(KNOWN_UI_ROUTE_PREFIXES);
const ASSET_FILE_EXTENSION_SET: ReadonlySet<string> = new Set(ASSET_FILE_EXTENSIONS);
const DOWNLOAD_FILE_EXTENSION_SET: ReadonlySet<string> = new Set(DOWNLOAD_FILE_EXTENSIONS);

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * The path with every percent-escape decoded, `%2F` and `%2E` included, as
 * nginx's `$uri` holds it when the generated map reads it. `new URL` has
 * already resolved the dot segments, `%2e` ones too, but it decodes nothing
 * else, so without this the two servers would answer `/chat/report%2Ejs` and
 * `/admin%2Fx` differently. Each segment is decoded on its own, so a
 * malformed escape stays as written without spoiling the rest.
 *
 * One difference is left: nginx also resolves a dot segment that only appears
 * once an escaped slash is decoded (`/x/..%2Fchat` is `/chat` to it), and
 * this does not.
 */
function decodeUiPath(uiPath: string): string {
  return uiPath.split("/").map(decodeSegment).join("/");
}

function firstSegmentIsKnownRoute(decodedPath: string): boolean {
  const first = decodedPath.split("/").find((segment) => segment.length > 0);
  if (first === undefined) {
    return true;
  }
  return KNOWN_UI_ROUTE_PREFIX_SET.has(`/${first.toLowerCase()}`);
}

/**
 * The extension of the last segment, case folded, or null. A leading dot is a
 * hidden name, not an extension, which is how `path.extname` reads it too.
 */
function lastSegmentExtension(decodedPath: string): string | null {
  const last = decodedPath.slice(decodedPath.lastIndexOf("/") + 1);
  const dot = last.lastIndexOf(".");
  return dot > 0 ? last.slice(dot).toLowerCase() : null;
}

/**
 * Whether the web UI has a page under this path: the root, or a path whose
 * first segment is one of KNOWN_UI_ROUTE_PREFIXES. `uiPath` is the request
 * path with any basePath already removed. It is decoded and its case folded,
 * as nginx's `$uri` is decoded before the generated map sees it and as React
 * Router folds case before it matches.
 */
export function isKnownUiRoutePath(uiPath: string): boolean {
  return firstSegmentIsKnownRoute(decodeUiPath(uiPath));
}

/**
 * How both servers answer a request no file on disk answers (#9):
 *
 *   page           the app shell with 200; the app's router takes it from there
 *   unknown-route  the same shell with 404, which the app renders as NotFound
 *   missing-file   a plain 404, never the shell
 */
export type UiMissAnswer = "page" | "unknown-route" | "missing-file";

/**
 * The answer to a miss at `uiPath`, the request path with any basePath
 * removed. An asset extension is a missing file anywhere. Otherwise a path
 * under a known route is a page. Otherwise a download extension is a missing
 * file, and anything else is an unknown route. control-ui.ts answers from
 * this, and the generated nginx map checks the same rules in the same order.
 */
export function classifyUiMiss(uiPath: string): UiMissAnswer {
  const decoded = decodeUiPath(uiPath);
  const extension = lastSegmentExtension(decoded);
  if (extension !== null && ASSET_FILE_EXTENSION_SET.has(extension)) {
    return "missing-file";
  }
  if (firstSegmentIsKnownRoute(decoded)) {
    return "page";
  }
  if (extension !== null && DOWNLOAD_FILE_EXTENSION_SET.has(extension)) {
    return "missing-file";
  }
  return "unknown-route";
}

export function isCompactPresentationRequest(params: { basePath: string; pathname: string; search: string }): boolean {
  const { basePath, pathname, search } = params;
  const uiPath = basePath && pathname.startsWith(`${basePath}/`) ? pathname.slice(basePath.length) : pathname;
  const presentation = new URLSearchParams(search).get("presentation");
  return SIDEKICK_PRESENTATION_ROUTES.some(
    (route) => route.presentation === presentation && (uiPath === route.base || uiPath.startsWith(`${route.base}/`)),
  );
}
