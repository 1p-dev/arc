import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as nodePath from "node:path";
import { AVATAR_NOSNIFF_HEADERS, AVATAR_OPEN_FLAGS, AVATAR_SVG_SECURITY_HEADERS } from "../agents/avatar-cache.js";
import { PROJECT_PICTURE_MAX_EDGE } from "../agents/avatar-sizes.js";
import { encodeAvatarWebp } from "../branding/transcode.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getProject, updateProject, type Project, type ProjectAvatar } from "./store.js";

const PROJECT_AVATAR_DIRNAME = "project-avatars";
const PROJECT_ICON_CACHE_DIRNAME = "project-icon-cache";
const PROJECT_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const PROJECT_ICON_MAX_BYTES = 256 * 1024;
const UNSAFE_SVG_PATTERN = /<script|<foreignObject|\bon\w+\s*=|javascript:/i;
const PROJECT_ID_PATTERN = /^[a-zA-Z0-9-]{1,128}$/;
const ICON_REF_PATTERN = /^(mdi|ph|tabler):([a-z0-9]+(?:-[a-z0-9]+)*)$/;
const PROJECT_ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";
const ICONIFY_API = "https://api.iconify.design";
const ICON_SEARCH_LIMIT = 48;
/**
 * On every answer under `/__avatars__/projects` and `/__avatars__/project-icons`:
 * the CORS headers the Projects page needs, and `nosniff`, so the declared type
 * is the one a browser uses.
 */
const PROJECT_ASSET_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  ...AVATAR_NOSNIFF_HEADERS,
} as const;

const POPULAR_ICON_REFS = [
  "mdi:briefcase-outline",
  "mdi:account-group-outline",
  "mdi:office-building-outline",
  "mdi:store-outline",
  "mdi:cart-outline",
  "mdi:chart-line",
  "mdi:bullhorn-outline",
  "mdi:palette-outline",
  "mdi:lightbulb-outline",
  "mdi:rocket-launch-outline",
  "mdi:code-braces",
  "mdi:server-outline",
  "mdi:shield-check-outline",
  "mdi:bank-outline",
  "mdi:school-outline",
  "mdi:medical-bag",
  "mdi:home-city-outline",
  "mdi:factory",
  "mdi:truck-outline",
  "mdi:food-outline",
  "mdi:calendar-check-outline",
  "mdi:message-text-outline",
  "mdi:folder-multiple-outline",
  "mdi:earth",
] as const;

type ProjectAvatarStorage = { stateDir: string | null };
/**
 * ONE storage handle across BOTH module graphs. The plugin loader evaluates
 * this module a second time in its own graph, and boot configures the state
 * dir exactly once -- through whichever copy `plugin/index.ts` reaches. A
 * per-graph handle leaves the other copy with `stateDir: null`, and every
 * avatar path built through it throws `project_avatar_storage_unconfigured`.
 * Held by Symbol.for so both graphs resolve the same object; proved by
 * `avatars.plugin-graph-singleton.test.ts`.
 */
const storage = resolveGlobalSingleton<ProjectAvatarStorage>(Symbol.for("player-one.projects.avatar-storage"), () => ({
  stateDir: null,
}));

export type ProjectIconSearchResult = {
  name: string;
  label: string;
};

type IconifyIcon = {
  body?: string;
  width?: number;
  height?: number;
};

type IconifyCollection = {
  prefix?: string;
  width?: number;
  height?: number;
  icons?: Record<string, IconifyIcon>;
};

export function configureProjectAvatarStorage(stateDir: string): void {
  storage.stateDir = nodePath.resolve(stateDir);
}

function requireStateDir(): string {
  if (!storage.stateDir) {
    throw new Error("project_avatar_storage_not_configured");
  }
  return storage.stateDir;
}

function validateProjectId(projectId: string): string {
  const value = projectId.trim();
  if (!PROJECT_ID_PATTERN.test(value)) {
    throw new Error("invalid_project_id");
  }
  return value;
}

function parseIconRef(value: string): { prefix: string; name: string } {
  const match = ICON_REF_PATTERN.exec(value.trim());
  if (!match) {
    throw new Error("invalid_project_avatar_icon");
  }
  return { prefix: match[1], name: match[2] };
}

function projectAvatarDir(): string {
  return nodePath.join(requireStateDir(), PROJECT_AVATAR_DIRNAME);
}

export function projectAvatarImagePath(projectId: string): string {
  return nodePath.join(projectAvatarDir(), `${validateProjectId(projectId)}.webp`);
}

function projectIconPath(iconRef: string): string {
  const { prefix, name } = parseIconRef(iconRef);
  return nodePath.join(requireStateDir(), PROJECT_ICON_CACHE_DIRNAME, prefix, `${name}.svg`);
}

async function writeAtomic(file: string, data: Buffer | string): Promise<void> {
  await fs.mkdir(nodePath.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temporary, data);
  await fs.rename(temporary, file);
}

function isWebp(buffer: Buffer): boolean {
  return buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP";
}

function avatarRevision(): string {
  return `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

function validateAvatarImage(buffer: Buffer): void {
  if (buffer.length === 0 || !isWebp(buffer)) {
    throw new Error("invalid_project_avatar_image");
  }
  if (buffer.length > PROJECT_AVATAR_MAX_BYTES) {
    throw new Error("project_avatar_too_large");
  }
}

/**
 * A project picture as it is kept: the bytes checked to be a WebP within the
 * cap, then decoded and written again at no more than `PROJECT_PICTURE_MAX_EDGE`,
 * turned upright. What was sent is never stored as sent: a trailing payload, a
 * picture that claims a huge canvas, and a photo's EXIF and GPS tags do not
 * survive the re-encode, and bytes that do not decode are refused. The route
 * answers without sign-in, so what it serves is a picture this runtime made.
 */
async function encodeProjectAvatar(buffer: Buffer): Promise<Buffer> {
  validateAvatarImage(buffer);
  try {
    return await encodeAvatarWebp(buffer, PROJECT_PICTURE_MAX_EDGE);
  } catch {
    throw new Error("invalid_project_avatar_image");
  }
}

async function readSafeRegularFile(file: string, maxBytes: number): Promise<Buffer | null> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, AVATAR_OPEN_FLAGS);
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) {
      return null;
    }
    const data = await handle.readFile();
    if (data.length === 0 || data.length > maxBytes) {
      return null;
    }
    return data;
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function isSafeCachedSvg(data: Buffer): boolean {
  const text = data.toString("utf-8").trim();
  return text.startsWith("<svg") && !UNSAFE_SVG_PATTERN.test(text);
}

async function readFileOrNull(file: string): Promise<Buffer | null> {
  return readSafeRegularFile(file, PROJECT_AVATAR_MAX_BYTES);
}

export async function readProjectAvatarImage(projectId: string): Promise<Buffer | null> {
  const data = await readSafeRegularFile(projectAvatarImagePath(projectId), PROJECT_AVATAR_MAX_BYTES);
  return data && isWebp(data) ? data : null;
}

export async function removeProjectAvatarImage(projectId: string): Promise<void> {
  await fs.rm(projectAvatarImagePath(projectId), { force: true });
}

export async function installProjectAvatarImage(projectIdValue: string, data: Buffer): Promise<Project> {
  const projectId = validateProjectId(projectIdValue);
  const existing = getProject(projectId);
  if (!existing) {
    throw new Error("project_not_found");
  }
  const encoded = await encodeProjectAvatar(data);
  const file = projectAvatarImagePath(projectId);
  const previous = await readFileOrNull(file);
  await writeAtomic(file, encoded);
  try {
    const project = updateProject(projectId, {
      avatar: { kind: "image", value: avatarRevision() },
    });
    return project;
  } catch (error) {
    if (previous) {
      await writeAtomic(file, previous);
    } else {
      await fs.rm(file, { force: true });
    }
    throw error;
  }
}

export async function setProjectAvatar(
  projectIdValue: string,
  avatar: Exclude<ProjectAvatar, { kind: "image" }>,
): Promise<Project> {
  const projectId = validateProjectId(projectIdValue);
  const existing = getProject(projectId);
  if (!existing) {
    throw new Error("project_not_found");
  }
  if (avatar.kind === "icon" && !avatar.value.startsWith("lucide:")) {
    await ensureProjectIconAssets([avatar.value]);
  }
  const project = updateProject(projectId, { avatar });
  if (existing.avatar.kind === "image") {
    await removeProjectAvatarImage(projectId);
  }
  return project;
}

function iconLabel(iconRef: string): string {
  const { name } = parseIconRef(iconRef);
  return name
    .replace(/-(?:outline|outlined|round|sharp|bold|fill|duotone)$/, "")
    .split("-")
    .filter(Boolean)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ");
}

function safeSvg(collection: IconifyCollection, icon: IconifyIcon): string | null {
  const body = icon.body?.trim();
  if (!body || UNSAFE_SVG_PATTERN.test(body)) {
    return null;
  }
  const width = icon.width ?? collection.width ?? 24;
  const height = icon.height ?? collection.height ?? 24;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" aria-hidden="true">${body}</svg>`;
}

async function fetchIconCollection(prefix: string, names: string[]): Promise<Map<string, string>> {
  const url = new URL(`${ICONIFY_API}/${prefix}.json`);
  url.searchParams.set("icons", names.join(","));
  const response = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  if (!response.ok) {
    throw new Error(`project_icon_download_failed:${response.status}`);
  }
  const collection = (await response.json()) as IconifyCollection;
  const result = new Map<string, string>();
  for (const name of names) {
    const icon = collection.icons?.[name];
    if (!icon) {
      continue;
    }
    const svg = safeSvg(collection, icon);
    if (svg) {
      result.set(`${prefix}:${name}`, svg);
    }
  }
  return result;
}

export async function ensureProjectIconAssets(iconRefs: string[]): Promise<string[]> {
  const unique = [...new Set(iconRefs.map((value) => value.trim()).filter(Boolean))];
  const missingByPrefix = new Map<string, string[]>();
  const available = new Set<string>();
  for (const iconRef of unique) {
    const { prefix, name } = parseIconRef(iconRef);
    try {
      await fs.access(projectIconPath(iconRef));
      available.add(iconRef);
    } catch {
      const names = missingByPrefix.get(prefix) ?? [];
      names.push(name);
      missingByPrefix.set(prefix, names);
    }
  }
  for (const [prefix, names] of missingByPrefix) {
    const fetched = await fetchIconCollection(prefix, names);
    await Promise.all(
      [...fetched].map(async ([iconRef, svg]) => {
        await writeAtomic(projectIconPath(iconRef), svg);
        available.add(iconRef);
      }),
    );
  }
  return unique.filter((iconRef) => available.has(iconRef));
}

async function cachedIconRefs(iconRefs: readonly string[]): Promise<string[]> {
  const result: string[] = [];
  for (const iconRef of iconRefs) {
    try {
      await fs.access(projectIconPath(iconRef));
      result.push(iconRef);
    } catch {
      // Not cached on this instance.
    }
  }
  return result;
}

export async function searchProjectIcons(queryValue: string): Promise<ProjectIconSearchResult[]> {
  const query = queryValue.trim().slice(0, 80);
  let iconRefs: string[] = [...POPULAR_ICON_REFS];
  if (query.length >= 2) {
    const url = new URL(`${ICONIFY_API}/search`);
    url.searchParams.set("query", query);
    url.searchParams.set("prefixes", "mdi,ph,tabler");
    url.searchParams.set("limit", String(ICON_SEARCH_LIMIT));
    const response = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!response.ok) {
      throw new Error(`project_icon_search_failed:${response.status}`);
    }
    const payload = (await response.json()) as { icons?: unknown };
    iconRefs = Array.isArray(payload.icons)
      ? payload.icons.filter((value): value is string => typeof value === "string" && ICON_REF_PATTERN.test(value))
      : [];
  }
  let available: string[];
  try {
    available = await ensureProjectIconAssets(iconRefs);
  } catch (error) {
    available = await cachedIconRefs(iconRefs);
    if (available.length === 0) {
      throw error;
    }
  }
  return available.map((name) => ({ name, label: iconLabel(name) }));
}

export async function installImportedProjectAvatar(
  sourceFile: string,
  targetProjectId: string,
): Promise<() => Promise<void>> {
  const encoded = await encodeProjectAvatar(await fs.readFile(sourceFile));
  const destination = projectAvatarImagePath(targetProjectId);
  const previous = await readFileOrNull(destination);
  await writeAtomic(destination, encoded);
  return async () => {
    if (previous) {
      await writeAtomic(destination, previous);
    } else {
      await fs.rm(destination, { force: true });
    }
  };
}

/** An asset's answer: its headers, and its body unless the request was a HEAD. */
function sendAsset(
  res: ServerResponse,
  method: string | undefined,
  asset: { contentType: string; data: Buffer; extraHeaders?: Record<string, string> },
): void {
  res.writeHead(200, {
    ...PROJECT_ASSET_HEADERS,
    ...asset.extraHeaders,
    "Content-Type": asset.contentType,
    "Content-Length": asset.data.length,
    "Cache-Control": PROJECT_ASSET_CACHE_CONTROL,
  });
  res.end(method === "HEAD" ? undefined : asset.data);
}

async function readAvatarBody(req: IncomingMessage): Promise<Buffer> {
  const declaredLength = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > PROJECT_AVATAR_MAX_BYTES) {
    throw new Error("project_avatar_too_large");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > PROJECT_AVATAR_MAX_BYTES) {
      throw new Error("project_avatar_too_large");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const data = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    ...PROJECT_ASSET_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": data.length,
    "Cache-Control": "no-store",
  });
  res.end(data);
}

/**
 * Handle project assets beneath the existing /__avatars__ route. Project
 * lists carry only the small avatar descriptor; image bytes are uploaded once
 * over HTTP and lazy-loaded by normal <img> requests.
 */
export async function handleProjectAvatarHttpRequest(
  /** The plugin passes its `api`, whose `logger` is the only part used. */
  api: { logger: { warn: (message: string) => void } },
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const avatarMatch = /^\/__avatars__\/projects\/([a-zA-Z0-9-]{1,128})\.webp\/?$/.exec(url.pathname);
  if (avatarMatch) {
    const projectId = avatarMatch[1];
    if (req.method === "OPTIONS") {
      res.writeHead(204, PROJECT_ASSET_HEADERS);
      res.end();
      return true;
    }
    try {
      if (req.method === "PUT") {
        const contentType = (req.headers["content-type"] ?? "").split(";", 1)[0]?.trim();
        if (contentType !== "image/webp") {
          sendJson(res, 415, { error: "project_avatar_must_be_webp" });
          return true;
        }
        const project = await installProjectAvatarImage(projectId, await readAvatarBody(req));
        sendJson(res, 200, { project });
        return true;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return true;
      }
      const data = await readProjectAvatarImage(projectId);
      if (!data) {
        res.writeHead(404, PROJECT_ASSET_HEADERS).end();
        return true;
      }
      sendAsset(res, req.method, { contentType: "image/webp", data });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      api.logger.warn(`[project-avatar] request failed: ${message}`);
      sendJson(res, message === "project_avatar_too_large" ? 413 : 400, { error: message });
    }
    return true;
  }

  const iconMatch = /^\/__avatars__\/project-icons\/(mdi|ph|tabler)\/([a-z0-9]+(?:-[a-z0-9]+)*)\.svg\/?$/.exec(
    url.pathname,
  );
  if (!iconMatch) {
    return false;
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204, PROJECT_ASSET_HEADERS);
    res.end();
    return true;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { error: "method_not_allowed" });
    return true;
  }
  try {
    const iconRef = `${iconMatch[1]}:${iconMatch[2]}`;
    await ensureProjectIconAssets([iconRef]);
    const data = await readSafeRegularFile(projectIconPath(iconRef), PROJECT_ICON_MAX_BYTES);
    if (!data || !isSafeCachedSvg(data)) {
      res.writeHead(404, PROJECT_ASSET_HEADERS).end();
      return true;
    }
    // An SVG is a document: it carries the policy the generated faces carry, so one opened as a page loads and runs nothing.
    sendAsset(res, req.method, {
      contentType: "image/svg+xml; charset=utf-8",
      data,
      extraHeaders: AVATAR_SVG_SECURITY_HEADERS,
    });
  } catch (error) {
    api.logger.warn(`[project-icon] serve failed: ${error instanceof Error ? error.message : String(error)}`);
    res.writeHead(404, PROJECT_ASSET_HEADERS).end();
  }
  return true;
}

// The `project.avatar.*` RPC registrar left with plugin-migration chunk 23's
// cutover: the handlers are core (gateway/server-methods/project-avatars.ts)
// and import this module directly.
