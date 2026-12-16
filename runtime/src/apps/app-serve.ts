/**
 * Serves an open Arc app's files: `/__files__/app_<instanceId>/<path>`, called first by the file route
 * (`agents/tools/serve-file.ts`), the prefix the UI's proxy and the content host already route.
 *
 * An instance is its app credential's (`app-credential.ts`): minted with it by `apps.session.mint`, and ended with it.
 * An instance that is unknown, expired or ended answers 404, the same for each, so a probe learns nothing. It is not a
 * hosting mount: no `site-mounts.json` row, no post token, no `__post__`; an app reaches the gateway only through the
 * SDK's port to the page that framed it.
 *
 * - Files come from the app's checked real folder (`resolveAppDir`, proven inside its `root.boundary`), each opened
 *   through `readAppFile`: no link, no hard link, no dot file, nothing outside the folder, at most
 *   `APP_SERVE_MAX_FILE_BYTES`. A project app's folder is the agent's to change, so it is checked on every request.
 * - Every response carries the app headers (`app-csp.ts`). The app is served on whichever host asks, never sent to
 *   the content host: its document is sandboxed to an opaque origin wherever it is, and `frame-ancestors 'self'`
 *   lets only the UI's own origin frame it.
 * - A page gets the instance id and the SDK in its head (`app-head.ts`); `__sdk.js`, in any folder of the app, is
 *   the shipped SDK (`runtime/assets/apps/sdk.js`), never a file of the app's own. Shipped `__ui/` files
 *   (`APP_UI_FILES` in `app-ui-assets.ts`: `org-chart.js`/`.css`, `chat-thread.js`/`.css`) are served in the same way,
 *   loaded by the page's own tags, with a content-hash `ETag` and `Cache-Control: private, no-cache` (304 on matching
 *   `If-None-Match`) so reloads don't re-transfer ~430 KB while keeping every security header (`CSP`, `nosniff`) and
 *   leaving every file of the app's own on `Cache-Control: no-store`.
 * - GET and HEAD only.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { guessSiteFileMime } from "../agents/tools/host-site-mime.js";
import { getAppCredentialStore, type AppCredentialStore } from "./app-credential.js";
import { appResponseHeaders } from "./app-csp.js";
import { appServePathProblem, readAppFile } from "./app-file-read.js";
import { APP_SDK_FILE, withAppHead } from "./app-head.js";
import { APP_UI_FILES, appUiFileOf, readShippedUiFile } from "./app-ui-assets.js";
import { resolveAppDir, resolveArcAppsDir, type AppDirResult } from "./folders.js";
import type { AppRef } from "./types.js";

export type AppServeDeps = {
  sessions: () => AppCredentialStore;
  resolveDir: (ref: AppRef) => Promise<AppDirResult>;
  /** The shipped SDK's bytes, or null when the build has none. */
  readSdk: () => Promise<Buffer | null>;
  /** A shipped component file's bytes (`app-ui-assets.ts`), or null when the build has none. */
  readUiFile: (file: string) => Promise<Buffer | null>;
};

/** The SDK every app page loads, shipped beside Arc's own apps. */
export const APP_SDK_ASSET = "sdk.js";

async function readShippedSdk(): Promise<Buffer | null> {
  try {
    return await readFile(path.join(resolveArcAppsDir(), APP_SDK_ASSET));
  } catch {
    return null;
  }
}

const defaultDeps = (): AppServeDeps => ({
  sessions: getAppCredentialStore,
  resolveDir: (ref) => resolveAppDir(ref),
  readSdk: readShippedSdk,
  readUiFile: readShippedUiFile,
});

type ServeResponse = {
  writeHead: (status: number, headers?: Record<string, string | number>) => unknown;
  end: (body?: string | Buffer) => unknown;
};

function answer(
  res: ServeResponse,
  status: number,
  body: string | Buffer,
  contentType = "text/plain; charset=utf-8",
  extra: Record<string, string> = {},
  head = false,
): true {
  const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  res.writeHead(status, {
    ...appResponseHeaders(),
    "Content-Type": contentType,
    "Content-Length": bytes.length,
    ...extra,
  });
  res.end(head ? undefined : bytes);
  return true;
}

/** The relative path a request names inside the app, or null when it cannot be decoded. */
function requestedPath(restRaw: string): string | null {
  let rel: string;
  try {
    // One slash, the one that separates the instance from the path: a second is an absolute path, and refused.
    rel = decodeURIComponent(restRaw).replace(/^\//, "");
  } catch {
    return null;
  }
  return !rel || rel.endsWith("/") ? `${rel}index.html` : rel;
}

/** True when an HTTP `If-None-Match` header matches `etag` (RFC 9110 §13.1.2 weak comparison). */
function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
  if (!header) {
    return false;
  }
  const trimmed = header.trim();
  if (trimmed === "*") {
    return true;
  }
  const stripWeak = (tag: string) => tag.trim().replace(/^W\//, "");
  const target = stripWeak(etag);
  return trimmed.split(",").some((part) => stripWeak(part) === target);
}

/**
 * Answers the request when its token is an app instance id, and returns true; false when it is not one, so the
 * caller carries on to the next kind of address.
 */
export async function tryServeAppInstance(
  input: {
    /** The `<id>` of `/__files__/<id>/...`. */
    instanceId: string;
    restRaw: string | undefined;
    urlPath: string;
    method: string;
    /** Raw HTTP `If-None-Match` header for conditional caching of shipped `__ui/` assets. */
    ifNoneMatch?: string;
    res: ServeResponse;
  },
  deps: AppServeDeps = defaultDeps(),
): Promise<boolean> {
  if (!input.instanceId.startsWith("app_")) {
    return false;
  }
  const { res } = input;
  const record = deps.sessions().getByInstance(input.instanceId);
  if (!record) {
    return answer(res, 404, "Not found");
  }
  const head = input.method === "HEAD";
  if (input.method !== "GET" && !head) {
    return answer(res, 405, "Method not allowed", undefined, { Allow: "GET, HEAD" });
  }
  // `/__files__/<id>` with no trailing slash would resolve the app's relative links one level up.
  if (input.restRaw === undefined || input.restRaw === "") {
    return answer(res, 301, "", undefined, { Location: input.urlPath.replace(/\/?$/, "/") });
  }
  const rel = requestedPath(input.restRaw);
  if (rel === null || appServePathProblem(rel)) {
    return answer(res, 400, "bad path");
  }
  if (path.posix.basename(rel) === APP_SDK_FILE) {
    const sdk = await deps.readSdk();
    return sdk ? answer(res, 200, sdk, "text/javascript; charset=utf-8", {}, head) : answer(res, 404, "file not found");
  }
  const uiFile = appUiFileOf(rel);
  if (uiFile) {
    const shipped = await deps.readUiFile(uiFile);
    if (!shipped) {
      return answer(res, 404, "file not found");
    }
    const etag = `"${createHash("sha256").update(shipped).digest("hex").slice(0, 16)}"`;
    const cacheHeaders = {
      "Cache-Control": "private, no-cache",
      ETag: etag,
    };
    if (ifNoneMatchMatches(input.ifNoneMatch, etag)) {
      res.writeHead(304, {
        ...appResponseHeaders(),
        ...cacheHeaders,
      });
      res.end();
      return true;
    }
    return answer(res, 200, shipped, APP_UI_FILES[uiFile], cacheHeaders, head);
  }
  const dir = await deps.resolveDir(record.ref).catch(() => null);
  if (!dir?.ok) {
    return answer(res, 410, "app gone");
  }
  const read = await readAppFile(dir.dir, rel);
  if (read.kind === "bad_path") {
    return answer(res, 400, "bad path");
  }
  if (read.kind === "not_found") {
    return answer(res, 404, "file not found");
  }
  if (read.kind === "too_large") {
    return answer(res, 413, "file too large");
  }
  const contentType = guessSiteFileMime(rel);
  const data = contentType.startsWith("text/html") ? withAppHead(read.data, record.instanceId) : read.data;
  return answer(res, 200, data, contentType, {}, head);
}
