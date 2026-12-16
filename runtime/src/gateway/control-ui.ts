import { createHash } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { PlayerOneConfig } from "../config/config.js";
import { matchBoundaryFileOpenFailure, openBoundaryFileSync } from "../infra/boundary-file-read.js";
import { isWithinDir } from "../infra/path-safety.js";
import { resolveRuntimeServiceVersion } from "../version.js";
import { DEFAULT_ASSISTANT_IDENTITY, resolveAssistantIdentity } from "./assistant-identity.js";
import { assetIntegrity } from "./control-ui-asset-integrity.js";
import type { UiAssetOriginGate } from "./control-ui-asset-origin-check.js";
import { addAssetIntegrity, findIndexHtmlEntryScript, rewriteIndexHtmlAssetUrls } from "./control-ui-asset-origin.js";
import { CONTROL_UI_BOOTSTRAP_CONFIG_PATH, type ControlUiBootstrapConfig } from "./control-ui-contract.js";
import {
  buildControlUiCspHeader,
  buildWasmWorkerCspHeader,
  computeInlineScriptHashes,
  isWasmWorkerAsset,
  sanitizeFrameAncestors,
} from "./control-ui-csp.js";
import {
  isReadHttpMethod,
  respondNotFound as respondControlUiNotFound,
  respondPlainText,
} from "./control-ui-http-utils.js";
import { classifyControlUiRequest, classifyUiMiss, isCompactPresentationRequest } from "./control-ui-routing.js";
import {
  buildControlUiAvatarUrl,
  CONTROL_UI_AVATAR_PREFIX,
  normalizeControlUiBasePath,
  resolveAssistantAvatarUrl,
} from "./control-ui-shared.js";
import {
  acceptedEncodings,
  cacheControlFor,
  ENCODING_FILE_SUFFIX,
  entityTagFor,
  isNotModified,
  isPrecompressedExtension,
  REVALIDATE_CACHE_CONTROL,
  type StaticContentEncoding,
} from "./control-ui-static.js";
import { SIDEKICK_EXTENSION_ORIGINS } from "./sidekick-extension-origins.js";

const ROOT_PREFIX = "/";
const CONTROL_UI_ASSETS_MISSING_MESSAGE =
  "No dashboard root configured. Set gateway.controlUi.root to the dashboard bundle.";

export type ControlUiRequestOptions = {
  basePath?: string;
  config?: PlayerOneConfig;
  agentId?: string;
  root?: ControlUiRootState;
};

export type ControlUiRootState =
  /** `assetOrigin`: present only when a UI asset origin is configured (control-ui-asset-origin-check.ts). */
  | { kind: "resolved"; path: string; assetOrigin?: UiAssetOriginGate }
  | { kind: "invalid"; path: string }
  | { kind: "missing" };

function contentTypeForExt(ext: string): string {
  switch (ext) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "application/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
    case ".map":
      return "application/json; charset=utf-8";
    case ".webmanifest":
      return "application/manifest+json";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".ico":
      return "image/x-icon";
    case ".txt":
      return "text/plain; charset=utf-8";
    // The 3D viewer's CAD parsers (ui/src/components/workspace/viewers/model/o3dv-libs.ts): browsers compile
    // WebAssembly as it streams in only when it arrives as application/wasm.
    case ".wasm":
      return "application/wasm";
    default:
      return "application/octet-stream";
  }
}

export type ControlUiAvatarResolution =
  | { kind: "none"; reason: string }
  | { kind: "local"; filePath: string }
  | { kind: "remote"; url: string }
  | { kind: "data"; url: string };

type ControlUiAvatarMeta = {
  avatarUrl: string | null;
};

function applyControlUiSecurityHeaders(res: ServerResponse, frameAncestors: readonly string[] = []) {
  // X-Frame-Options has no origin-list form: it is DENY or nothing. Where an
  // operator has pinned a frame ancestor for the compact presentation, the CSP
  // directive is the whole answer and the legacy header would only contradict
  // it (browsers ignore it when frame-ancestors is present, but a header that
  // says the opposite of the policy is worth not sending).
  if (frameAncestors.length === 0) {
    res.setHeader("X-Frame-Options", "DENY");
  }
  res.setHeader("Content-Security-Policy", buildControlUiCspHeader({ frameAncestors }));
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
}

/**
 * Who may frame a Sidekick presentation (`?presentation=compact|sidebar|viewer`
 * on its own route): the Sidekick extensions, built in, plus whatever
 * `ui.frameAncestors` adds. Empty everywhere else, so the rest of the Control
 * UI keeps `frame-ancestors 'none'` whatever an operator configures
 * (private-repo/1p/plans/sidekick/sections/30-extension.md).
 */
function resolveControlUiFrameAncestors(params: { config: PlayerOneConfig | undefined; compact: boolean }): string[] {
  if (!params.compact) {
    return [];
  }
  const configured = sanitizeFrameAncestors(params.config?.ui?.frameAncestors);
  return [...new Set([...SIDEKICK_EXTENSION_ORIGINS, ...configured])];
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.end(JSON.stringify(body));
}

function respondControlUiAssetsUnavailable(res: ServerResponse, options?: { configuredRootPath?: string }) {
  if (options?.configuredRootPath) {
    respondPlainText(
      res,
      503,
      `Dashboard assets not found at ${options.configuredRootPath}. Point gateway.controlUi.root at a directory holding index.html.`,
    );
    return;
  }
  respondPlainText(res, 503, CONTROL_UI_ASSETS_MISSING_MESSAGE);
}

function isValidAgentId(agentId: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(agentId);
}

/**
 * `/avatar/<agentId>`, read without sign-in. It decides what the request is and
 * answers the meta and the "no picture" cases itself; it never reads a picture
 * file: a local one is handed to `serveLocalAvatar`, which is the same guard
 * every other route that serves an agent's picture without sign-in goes through
 * (`serveA2aSharedAvatar` with `outside`: the 250 px derivative, decoded before
 * it is sent). This route used to send the kept file as it was, which became
 * the full-size picture when pictures were kept at 1024 px.
 */
export function handleControlUiAvatarRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    basePath?: string;
    resolveAvatar: (agentId: string) => ControlUiAvatarResolution;
    serveLocalAvatar: (req: IncomingMessage, res: ServerResponse, agentId: string) => Promise<void>;
  },
): boolean | Promise<boolean> {
  const urlRaw = req.url;
  if (!urlRaw) {
    return false;
  }
  if (!isReadHttpMethod(req.method)) {
    return false;
  }

  const url = new URL(urlRaw, "http://localhost");
  const basePath = normalizeControlUiBasePath(opts.basePath);
  const pathname = url.pathname;
  const pathWithBase = basePath ? `${basePath}${CONTROL_UI_AVATAR_PREFIX}/` : `${CONTROL_UI_AVATAR_PREFIX}/`;
  if (!pathname.startsWith(pathWithBase)) {
    return false;
  }

  applyControlUiSecurityHeaders(res);

  const agentIdParts = pathname.slice(pathWithBase.length).split("/").filter(Boolean);
  const agentId = agentIdParts[0] ?? "";
  if (agentIdParts.length !== 1 || !agentId || !isValidAgentId(agentId)) {
    respondControlUiNotFound(res);
    return true;
  }

  if (url.searchParams.get("meta") === "1") {
    const resolved = opts.resolveAvatar(agentId);
    const avatarUrl =
      resolved.kind === "local"
        ? buildControlUiAvatarUrl(basePath, agentId)
        : resolved.kind === "remote" || resolved.kind === "data"
          ? resolved.url
          : null;
    sendJson(res, 200, { avatarUrl } satisfies ControlUiAvatarMeta);
    return true;
  }

  const resolved = opts.resolveAvatar(agentId);
  if (resolved.kind !== "local") {
    respondControlUiNotFound(res);
    return true;
  }

  return opts.serveLocalAvatar(req, res, agentId).then(() => true);
}

type SafeControlUiFile = { path: string; fd: number; stat: fs.Stats };

/** ETag and Last-Modified for one representation; true when the request's own copy is still current. */
function applyValidators(
  req: IncomingMessage,
  res: ServerResponse,
  stat: fs.Stats,
  encoding?: StaticContentEncoding,
  variant?: string,
): boolean {
  const etag = entityTagFor(stat, encoding, variant);
  res.setHeader("ETag", etag);
  res.setHeader("Last-Modified", stat.mtime.toUTCString());
  return isNotModified(req, { etag, mtimeMs: stat.mtimeMs });
}

function respondNotModified(res: ServerResponse) {
  res.statusCode = 304;
  res.end();
}

/** The ETag part that tells index.html pointed at an asset origin from the file as it is, and one origin from another. */
function assetOriginTagVariant(origin: string): string {
  return `ao${createHash("sha256").update(origin).digest("hex").slice(0, 8)}`;
}

/**
 * index.html is always sent whole and uncompressed: its CSP names the hashes of
 * its inline scripts, computed from these exact bytes, and a pre-compressed
 * sibling could lag the file it was made from. It is small (about 7 KB) and is
 * revalidated on every load, so a 304 is the common answer.
 *
 * `status` 404 is the same shell for a path the web UI has no page under
 * (#9): a person still gets the app, which renders its NotFound page, and a
 * caller reading the status learns nothing was delivered. That answer carries
 * no validators and is never a 304, since a 304 would tell a cache its stored
 * copy of a 200 is still good.
 */
function serveControlUiIndexHtml(
  req: IncomingMessage,
  res: ServerResponse,
  file: SafeControlUiFile,
  opts: {
    frameAncestors?: readonly string[];
    status?: 200 | 404;
    assetOrigin?: UiAssetOriginGate;
    /** The bundle's real root, for the digests of its own assets (control-ui-asset-integrity.ts). */
    rootReal?: string;
  } = {},
) {
  const frameAncestors = opts.frameAncestors ?? [];
  const status = opts.status ?? 200;
  const raw = fs.readFileSync(file.fd, "utf8");
  // A UI asset origin is used only once its check has passed for this very document's entry script; otherwise
  // the file goes out as it is, under the policy and validator it always had.
  // The tags then carry the digests of this gateway's own files, so a file the origin swapped fails in the browser;
  // a page with any tag this bundle has no digest for is not pointed there.
  const verified = opts.assetOrigin?.originFor(findIndexHtmlEntryScript(raw)) ?? null;
  const rootReal = opts.rootReal;
  const withIntegrity =
    verified && rootReal ? addAssetIntegrity(raw, (assetPath) => assetIntegrity(rootReal, assetPath)) : null;
  const assetOrigin = withIntegrity ? verified : null;
  const body = withIntegrity && assetOrigin ? rewriteIndexHtmlAssetUrls(withIntegrity, assetOrigin) : raw;
  // Hashed from the bytes sent, so a rewrite can never leave a hash behind.
  const hashes = computeInlineScriptHashes(body);
  if (hashes.length > 0 || assetOrigin) {
    res.setHeader(
      "Content-Security-Policy",
      buildControlUiCspHeader({ inlineScriptHashes: hashes, frameAncestors, assetOrigin }),
    );
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", REVALIDATE_CACHE_CONTROL);
  if (status === 404) {
    res.statusCode = 404;
  } else if (
    applyValidators(req, res, file.stat, undefined, assetOrigin ? assetOriginTagVariant(assetOrigin) : undefined)
  ) {
    respondNotModified(res);
    return;
  }
  res.setHeader("Content-Length", String(Buffer.byteLength(body)));
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  res.end(body);
}

/**
 * Any other file in the bundle. Content-hashed `assets/*` are cached for a
 * year; everything else is revalidated. When the client accepts it and the
 * build wrote one, the `.br` or `.gz` sibling is sent instead, opened through
 * the same root-boundary check as the file itself; otherwise the file as is.
 */
function serveControlUiFile(
  req: IncomingMessage,
  res: ServerResponse,
  params: { rootReal: string; requestedPath: string; relPath: string; file: SafeControlUiFile },
) {
  const ext = path.extname(params.requestedPath).toLowerCase();
  const compressible = isPrecompressedExtension(ext);
  let served = params.file;
  let encoding: StaticContentEncoding | undefined;
  let sibling: SafeControlUiFile | null = null;
  try {
    if (compressible) {
      for (const candidate of acceptedEncodings(req.headers?.["accept-encoding"])) {
        sibling = resolveSafeControlUiFile(
          params.rootReal,
          `${params.requestedPath}${ENCODING_FILE_SUFFIX[candidate]}`,
          true,
        );
        if (sibling) {
          served = sibling;
          encoding = candidate;
          break;
        }
      }
    }
    res.setHeader("Content-Type", contentTypeForExt(ext));
    res.setHeader("Cache-Control", cacheControlFor(params.relPath));
    // The 3D viewer's CAD parser runs in this worker under a policy of its own (control-ui-csp.ts), in place of
    // the page's.
    if (isWasmWorkerAsset(params.relPath)) {
      res.setHeader("Content-Security-Policy", buildWasmWorkerCspHeader());
    }
    if (compressible) {
      res.setHeader("Vary", "Accept-Encoding");
    }
    if (encoding) {
      res.setHeader("Content-Encoding", encoding);
    }
    if (applyValidators(req, res, served.stat, encoding)) {
      respondNotModified(res);
      return;
    }
    if (req.method === "HEAD") {
      res.setHeader("Content-Length", String(served.stat.size));
      res.end();
      return;
    }
    const body = fs.readFileSync(served.fd);
    res.setHeader("Content-Length", String(body.length));
    res.end(body);
  } finally {
    if (sibling) {
      fs.closeSync(sibling.fd);
    }
  }
}

function isExpectedSafePathError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

function resolveSafeControlUiFile(
  rootReal: string,
  filePath: string,
  rejectHardlinks: boolean,
): SafeControlUiFile | null {
  const opened = openBoundaryFileSync({
    absolutePath: filePath,
    rootPath: rootReal,
    rootRealPath: rootReal,
    boundaryLabel: "control ui root",
    skipLexicalRootCheck: true,
    rejectHardlinks,
  });
  if (!opened.ok) {
    return matchBoundaryFileOpenFailure(opened, {
      io: (failure) => {
        throw failure.error;
      },
      fallback: () => null,
    });
  }
  return { path: opened.path, fd: opened.fd, stat: opened.stat };
}

function isSafeRelativePath(relPath: string) {
  if (!relPath) {
    return false;
  }
  const normalized = path.posix.normalize(relPath);
  if (path.posix.isAbsolute(normalized) || path.win32.isAbsolute(normalized)) {
    return false;
  }
  if (normalized.startsWith("../") || normalized === "..") {
    return false;
  }
  if (normalized.includes("\0")) {
    return false;
  }
  return true;
}

export function handleControlUiHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts?: ControlUiRequestOptions,
): boolean {
  const urlRaw = req.url;
  if (!urlRaw) {
    return false;
  }
  const url = new URL(urlRaw, "http://localhost");
  const basePath = normalizeControlUiBasePath(opts?.basePath);
  const pathname = url.pathname;
  const route = classifyControlUiRequest({
    basePath,
    pathname,
    search: url.search,
    method: req.method,
  });
  if (route.kind === "not-control-ui") {
    return false;
  }
  const frameAncestors = resolveControlUiFrameAncestors({
    config: opts?.config,
    compact: isCompactPresentationRequest({ basePath, pathname, search: url.search }),
  });
  if (route.kind === "not-found") {
    applyControlUiSecurityHeaders(res, frameAncestors);
    respondControlUiNotFound(res);
    return true;
  }
  if (route.kind === "redirect") {
    applyControlUiSecurityHeaders(res, frameAncestors);
    res.statusCode = 302;
    res.setHeader("Location", route.location);
    res.end();
    return true;
  }

  applyControlUiSecurityHeaders(res, frameAncestors);

  const bootstrapConfigPath = basePath
    ? `${basePath}${CONTROL_UI_BOOTSTRAP_CONFIG_PATH}`
    : CONTROL_UI_BOOTSTRAP_CONFIG_PATH;
  if (pathname === bootstrapConfigPath) {
    const config = opts?.config;
    const identity = config
      ? resolveAssistantIdentity({ cfg: config, agentId: opts?.agentId })
      : DEFAULT_ASSISTANT_IDENTITY;
    const avatarValue = resolveAssistantAvatarUrl({
      avatar: identity.avatar,
      agentId: identity.agentId,
      basePath,
    });
    if (req.method === "HEAD") {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache");
      res.end();
      return true;
    }
    sendJson(res, 200, {
      basePath,
      assistantName: identity.name,
      assistantAvatar: avatarValue ?? identity.avatar,
      assistantAgentId: identity.agentId,
      serverVersion: resolveRuntimeServiceVersion(process.env),
    } satisfies ControlUiBootstrapConfig);
    return true;
  }

  const rootState = opts?.root;
  if (rootState?.kind === "invalid") {
    respondControlUiAssetsUnavailable(res, { configuredRootPath: rootState.path });
    return true;
  }
  if (rootState?.kind === "missing") {
    respondControlUiAssetsUnavailable(res);
    return true;
  }

  const root = rootState?.kind === "resolved" ? rootState.path : null;
  const assetOrigin = rootState?.kind === "resolved" ? rootState.assetOrigin : undefined;
  if (!root) {
    respondControlUiAssetsUnavailable(res);
    return true;
  }

  const rootReal = (() => {
    try {
      return fs.realpathSync(root);
    } catch (error) {
      if (isExpectedSafePathError(error)) {
        return null;
      }
      throw error;
    }
  })();
  if (!rootReal) {
    respondControlUiAssetsUnavailable(res);
    return true;
  }

  const uiPath = basePath && pathname.startsWith(`${basePath}/`) ? pathname.slice(basePath.length) : pathname;
  const rel = (() => {
    if (uiPath === ROOT_PREFIX) {
      return "";
    }
    const assetsIndex = uiPath.indexOf("/assets/");
    if (assetsIndex >= 0) {
      return uiPath.slice(assetsIndex + 1);
    }
    return uiPath.slice(1);
  })();
  const requested = rel && !rel.endsWith("/") ? rel : `${rel}index.html`;
  const fileRel = requested || "index.html";
  if (!isSafeRelativePath(fileRel)) {
    respondControlUiNotFound(res);
    return true;
  }

  const filePath = path.resolve(root, fileRel);
  if (!isWithinDir(root, filePath)) {
    respondControlUiNotFound(res);
    return true;
  }

  // The root is always a configured bundle now, never a package this process can
  // vouch for, so a hardlinked file under it is never served.
  const safeFile = resolveSafeControlUiFile(rootReal, filePath, true);
  if (safeFile) {
    try {
      if (path.basename(safeFile.path) === "index.html") {
        serveControlUiIndexHtml(req, res, safeFile, { frameAncestors, assetOrigin, rootReal });
        return true;
      }
      serveControlUiFile(req, res, {
        rootReal,
        requestedPath: filePath,
        relPath: path.posix.normalize(fileRel),
        file: safeFile,
      });
      return true;
    } finally {
      fs.closeSync(safeFile.fd);
    }
  }

  // Nothing on disk answers. classifyUiMiss decides how, by the same rules the
  // UI image's nginx reads (#9). A missing file is a plain 404, never the app
  // shell: a missing script must not come back as HTML, and a broken download
  // link must not look delivered. Dotted page paths such as /agents/jane.doe,
  // and chat routes ending in a peer's address, still reach the app's router.
  const miss = classifyUiMiss(uiPath);
  if (miss === "missing-file") {
    respondControlUiNotFound(res);
    return true;
  }

  // SPA fallback (client-side router): index.html for any page path. Under a
  // known top-level route it is a 200 and the app's router takes it from
  // there; anywhere else it is the same shell with 404, which the app renders
  // as its NotFound page.
  const indexPath = path.join(root, "index.html");
  const safeIndex = resolveSafeControlUiFile(rootReal, indexPath, true);
  if (safeIndex) {
    try {
      serveControlUiIndexHtml(req, res, safeIndex, {
        frameAncestors,
        status: miss === "page" ? 200 : 404,
        assetOrigin,
        rootReal,
      });
      return true;
    } finally {
      fs.closeSync(safeIndex.fd);
    }
  }

  respondControlUiNotFound(res);
  return true;
}
