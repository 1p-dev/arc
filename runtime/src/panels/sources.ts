import fs from "node:fs/promises";
import path from "node:path";
import { resolveTeamCaller } from "../agents/tools/teams/caller.js";
import { isPageId } from "../apps/pages.js";
import { readAppPages } from "../apps/placements.js";
import type { AppPage } from "../apps/types.js";
import { AgentProtectedPathError, createAgentProtectedPathPolicy } from "../infra/agent-protected-path.js";
import { fetchWithSsrFGuard, type GuardedFetchOptions } from "../infra/net/fetch-guard.js";
import { getTeam, mayReadTeam } from "../teams/read.js";
import { TEAM_ID_PATTERN } from "../teams/types.js";
import {
  isPathWithinWorkspace,
  requireWorkspaceAccess,
  requireWorkspaceFileAccess,
  resolveWorkspaceCallerProjectId,
  type WorkspaceCallerContext,
} from "../workspaces/access.js";
import { workspaceGet } from "../workspaces/manager.js";
import { parseAppTabSource, resolveAppTabSource, type AppTabDeps } from "./app-source.js";
import type { PanelRefusal } from "./state.js";
import { parseTodoTabSource } from "./todo-source.js";
import {
  PANEL_TAB_KINDS,
  type PanelAppSource,
  type PanelFileSource,
  type PanelPageSource,
  type PanelSourceByKind,
  type PanelTabKind,
  type PanelUrlSource,
} from "./types.js";

/**
 * What a tab may point at, checked by whoever opens it (private-repo/1p/plans/panels/,
 * "The state"). Two layers:
 *
 * - `parsePanelSource`: the shape, pure. Ids and paths are bounded strings
 *   with no control characters; a URL is http(s), or on this site a hosting
 *   mount (`/__files__/`) or a browser-login view (`/v1/browser-login/`), never
 *   `javascript:`, `data:`, `file:` or another origin in disguise; a URL is
 *   stored as the parser normalised it, so what reaches the agent's context is
 *   what the browser will load (the 2026-10-13 review).
 * - `resolvePanelSource`: the access, async. A workspace path must resolve
 *   inside its workspace, symlinks included, and for an agent through the
 *   same authority the file tools ask (`requireWorkspaceFileAccess`); a URL is
 *   probed for whether it will render in a frame at all.
 *
 * The browser never trusts a tab to authorise anything: it reads a file
 * through the workspace RPCs, which check again. These checks make sure a tab
 * cannot name what its opener could not reach.
 */

const MAX_ID = 200;
const MAX_PATH = 4096;
const MAX_URL = 4096;

function refuse(code: string, message: string): PanelRefusal {
  return { ok: false, code, message };
}

export function isPanelTabKind(value: unknown): value is PanelTabKind {
  return typeof value === "string" && (PANEL_TAB_KINDS as readonly string[]).includes(value);
}

// C0 controls and DEL: a newline in a path or a URL would start a new line in the agent's [Open tabs] context.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** A 1-based line number, or null when it is not one. */
function lineNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 10_000_000 ? value : null;
}

/** "90", "1m30s" or "1h2m3s" as seconds; 0 when it is none of those. */
function startSeconds(raw: string | null): number {
  if (!raw) {
    return 0;
  }
  if (/^\d+$/.test(raw)) {
    return Number(raw);
  }
  const m = raw.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : 0;
}

/**
 * A video page's player, which plays inside a tab: YouTube's watch pages and
 * Vimeo's refuse to be framed, their players are made to be (operator,
 * 2026-10-13: "play a video easily in a tab ... a remote youtube video").
 * YouTube goes to its no-cookie player, keeping a start time. Null for any
 * other address, which is shown as it is.
 */
export function videoPlayerUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^(?:www|m)\./, "");
  let id: string | null = null;
  if (host === "youtube.com" || host === "music.youtube.com") {
    if (u.pathname === "/watch") {
      id = u.searchParams.get("v");
    } else {
      id = u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]+)/)?.[1] ?? null;
    }
  } else if (host === "youtu.be") {
    id = u.pathname.slice(1).split("/")[0] || null;
  } else if (host === "vimeo.com") {
    const vimeo = u.pathname.match(/^\/(\d+)(?:\/|$)/)?.[1];
    return vimeo ? `https://player.vimeo.com/video/${vimeo}` : null;
  }
  if (!id || !/^[\w-]{6,20}$/.test(id)) {
    return null;
  }
  const start = startSeconds(u.searchParams.get("t") ?? u.searchParams.get("start"));
  return `https://www.youtube-nocookie.com/embed/${id}${start ? `?start=${start}` : ""}`;
}

function boundedString(value: unknown, max: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || CONTROL_CHARACTERS.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/** The paths on Player One's own site a tab may frame: hosting mounts for a page, the browser-login view for the browser. */
const SAME_SITE_PREFIXES: Record<"url" | "browser", string> = { url: "/__files__/", browser: "/v1/browser-login/" };
const SAME_SITE_BASE = "http://same-site.invalid";

/**
 * A URL a tab may frame, normalised: absolute http(s) as the URL parser writes
 * it, or a path on Player One's own site under the kind's prefix. A path is resolved
 * against a placeholder origin and must stay on it, which refuses `//host`,
 * `/\\host` and `/<tab>/host` alike (browsers drop tabs and read a backslash
 * as a slash). Null for anything else.
 */
export function parsePanelUrl(value: unknown, kind: "url" | "browser" = "url"): string | null {
  const url = boundedString(value, MAX_URL);
  if (!url) {
    return null;
  }
  if (url.startsWith("/") || url.startsWith("\\")) {
    let resolved: URL;
    try {
      resolved = new URL(url, SAME_SITE_BASE);
    } catch {
      return null;
    }
    if (resolved.origin !== SAME_SITE_BASE || url.startsWith("//") || url.includes("\\")) {
      return null;
    }
    const path = `${resolved.pathname}${resolved.search}${resolved.hash}`;
    return path.startsWith(SAME_SITE_PREFIXES[kind]) ? path : null;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
}

export type ParsedPanelSource<K extends PanelTabKind = PanelTabKind> =
  | { ok: true; source: PanelSourceByKind[K] }
  | PanelRefusal;

export function parsePanelSource(kind: PanelTabKind, raw: Record<string, unknown>): ParsedPanelSource {
  switch (kind) {
    case "file":
    case "flow": {
      const workspaceId = boundedString(raw.workspaceId, MAX_ID);
      const filePath = boundedString(raw.path, MAX_PATH);
      if (!workspaceId || !filePath) {
        return refuse(
          "invalid_source",
          `A ${kind} tab needs workspaceId (an id from workspace_list) and path (the file inside that workspace).`,
        );
      }
      if (kind === "file" && raw.line !== undefined) {
        const line = lineNumber(raw.line);
        const lineEnd = raw.lineEnd === undefined ? undefined : lineNumber(raw.lineEnd);
        if (line === null || lineEnd === null || (lineEnd !== undefined && lineEnd < line)) {
          return refuse("invalid_source", "line (and lineEnd) must be 1-based line numbers, lineEnd not before line.");
        }
        return { ok: true, source: { workspaceId, path: filePath, line, ...(lineEnd ? { lineEnd } : {}) } };
      }
      return { ok: true, source: { workspaceId, path: filePath } };
    }
    case "folder": {
      const workspaceId = boundedString(raw.workspaceId, MAX_ID);
      if (!workspaceId) {
        return refuse(
          "invalid_source",
          "A folder tab needs workspaceId (an id from workspace_list), and optionally path.",
        );
      }
      const folderPath = raw.path === undefined || raw.path === "" ? undefined : boundedString(raw.path, MAX_PATH);
      if (folderPath === null) {
        return refuse("invalid_source", "path must be a folder inside the workspace.");
      }
      return { ok: true, source: folderPath ? { workspaceId, path: folderPath } : { workspaceId } };
    }
    case "url":
    case "browser": {
      const url = parsePanelUrl(raw.url, kind);
      if (!url) {
        return refuse(
          "invalid_url",
          kind === "browser"
            ? "url must be the address start_login returned (http(s), or this site's /v1/browser-login/... path)."
            : "url must be an http(s) address, or a hosting mount on this site (/__files__/...).",
        );
      }
      if (kind === "browser") {
        return { ok: true, source: { url } };
      }
      const playable = videoPlayerUrl(url) ?? url;
      const workspaceId = raw.workspaceId === undefined ? undefined : boundedString(raw.workspaceId, MAX_ID);
      if (workspaceId === null) {
        return refuse("invalid_source", "workspaceId must be an id from workspace_list.");
      }
      return { ok: true, source: workspaceId ? { url: playable, workspaceId } : { url: playable } };
    }
    case "forge": {
      const templateId = raw.templateId === undefined ? undefined : boundedString(raw.templateId, MAX_ID);
      if (templateId === null) {
        return refuse("invalid_source", "templateId must be an agent template id.");
      }
      return { ok: true, source: templateId ? { templateId } : {} };
    }
    case "provider-approval": {
      const providerId = boundedString(raw.providerId, MAX_ID);
      if (!providerId) {
        return refuse("invalid_source", "A provider-approval tab needs providerId.");
      }
      return { ok: true, source: { providerId } };
    }
    case "card": {
      const uiId = boundedString(raw.uiId, MAX_ID);
      if (!uiId || !/^ui_[A-Za-z0-9]+$/.test(uiId)) {
        return refuse(
          "invalid_source",
          "A card tab needs uiId, the id ui_show returned for a card shown in this chat.",
        );
      }
      return { ok: true, source: { uiId } };
    }
    case "todo":
      return parseTodoTabSource(raw);
    case "team": {
      const teamId = boundedString(raw.teamId, MAX_ID);
      if (!teamId || !new RegExp(TEAM_ID_PATTERN).test(teamId)) {
        return refuse("invalid_source", "A team tab needs teamId, a team's id from team_list.");
      }
      return { ok: true, source: { teamId } };
    }
    case "app":
      return parseAppTabSource(raw);
    case "page": {
      const pageId = boundedString(raw.pageId, MAX_ID);
      if (!pageId || !isPageId(pageId)) {
        return refuse("invalid_source", 'A page tab needs pageId, a configurable page\'s id (such as "dashboard").');
      }
      return { ok: true, source: { pageId } };
    }
  }
}

/**
 * A team tab names a team that is there, and, for an agent, one it may read
 * by the rules `team_list` follows (a sandboxed run reads none; otherwise
 * `mayReadTeam`), so a tab never draws for the person a team the agent could
 * not have named. The operator reads every team, as on the Teams page.
 */
function resolveTeamTab(teamId: string, opener: PanelOpener): ParsedPanelSource {
  const caller = opener.actor === "agent" ? resolveTeamCaller(opener.workspace) : null;
  if (caller?.sandboxed) {
    return refuse("access_denied", "A sandboxed agent cannot show teams.");
  }
  const read = getTeam({ id: teamId });
  if (!read.ok) {
    return refuse("team_not_found", read.message);
  }
  if (caller && !mayReadTeam(read.team, caller)) {
    return refuse(
      "team_not_in_project",
      `Team ${teamId} is not in this chat's project, and you are not one of its members. team_list shows the teams you can show.`,
    );
  }
  return { ok: true, source: { teamId: read.team.id } };
}

/** Who is opening the tab: the agent, through its own workspace authority, or the operator, who owns every workspace. */
export type PanelOpener = { actor: "agent"; workspace: WorkspaceCallerContext } | { actor: "operator" };

type EmbedCheck = { embeddable: true } | { embeddable: false; blocked: NonNullable<PanelUrlSource["blocked"]> };

/** What the response's headers say about framing: allowed, or the header that refuses it. */
export function embedBlockFromHeaders(headers: Headers): EmbedCheck {
  const xfo = headers.get("x-frame-options")?.trim().toLowerCase();
  if (xfo === "deny" || xfo === "sameorigin" || xfo?.startsWith("allow-from")) {
    return {
      embeddable: false,
      blocked: { reason: "x-frame-options", header: `X-Frame-Options: ${xfo}`.slice(0, 512) },
    };
  }
  const frameAncestors = (headers.get("content-security-policy") || "")
    .split(";")
    .map((d) => d.trim())
    .find((d) => d.toLowerCase().startsWith("frame-ancestors"));
  if (frameAncestors) {
    const tokens = new Set(
      frameAncestors
        .split(/\s+/)
        .slice(1)
        .map((t) => t.toLowerCase()),
    );
    if (!(tokens.has("*") || tokens.has("https:") || tokens.has("http:"))) {
      return {
        embeddable: false,
        blocked: { reason: "csp-frame-ancestors", header: `Content-Security-Policy: ${frameAncestors}`.slice(0, 512) },
      };
    }
  }
  return { embeddable: true };
}

export type EmbedProbeDeps = Pick<GuardedFetchOptions, "fetchImpl" | "lookupFn">;

/**
 * Will the page render inside a frame? A site sending X-Frame-Options or a
 * restrictive `frame-ancestors` is blocked by the browser with no error the
 * person can act on, so the tab shows an "open in a new tab" card instead of a
 * blank pane. The probe goes through the SSRF guard (no private, loopback or
 * metadata addresses, redirects checked hop by hop) and is released at once,
 * body unread. A probe that fails or is refused lets the frame try: the
 * browser, not the runtime, is what loads the page.
 */
export async function checkUrlEmbeddable(
  url: string,
  deps: EmbedProbeDeps = {},
  timeoutMs = 4000,
): Promise<EmbedCheck> {
  for (const method of ["HEAD", "GET"] as const) {
    let result: Awaited<ReturnType<typeof fetchWithSsrFGuard>> | null = null;
    try {
      result = await fetchWithSsrFGuard({
        url,
        init: { method },
        timeoutMs,
        maxRedirects: 3,
        auditContext: "panels-embed-probe",
        ...deps,
      });
      const { response } = result;
      // Some origins refuse HEAD; ask again with GET rather than read the refusal's headers.
      if (method === "HEAD" && !response.ok && (response.status === 405 || response.status === 501)) {
        continue;
      }
      return embedBlockFromHeaders(response.headers);
    } catch {
      if (method === "HEAD") {
        continue;
      }
      return { embeddable: true };
    } finally {
      await result?.release().catch(() => undefined);
    }
  }
  return { embeddable: true };
}

async function realpathOrNull(target: string): Promise<string | null> {
  try {
    return await fs.realpath(target);
  } catch {
    return null;
  }
}

/**
 * A workspace path for a tab: inside the workspace lexically AND after
 * symlinks, existing, and a file or a folder as the kind needs. Returns the
 * workspace's canonical id and the path relative to its root.
 */
async function resolveWorkspaceTarget(params: {
  workspaceId: string;
  relPath: string | undefined;
  want: "file" | "folder";
  opener: PanelOpener;
}): Promise<{ ok: true; workspaceId: string; path: string } | PanelRefusal> {
  let root: string;
  let workspaceId: string;
  try {
    if (params.opener.actor === "agent") {
      const access = await requireWorkspaceFileAccess(
        params.workspaceId,
        undefined,
        params.relPath ?? ".",
        params.opener.workspace,
        "use",
      );
      root = path.resolve(access.workspace.localPath);
      workspaceId = access.workspace.id;
    } else {
      const workspace = await workspaceGet(params.workspaceId);
      if (!workspace) {
        return refuse("workspace_not_found", "No such workspace.");
      }
      root = path.resolve(workspace.localPath);
      workspaceId = workspace.id;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return refuse("workspace_access_refused", message);
  }
  const target = path.resolve(root, params.relPath ?? ".");
  if (!isPathWithinWorkspace(root, target)) {
    return refuse("invalid_workspace_path", "path must stay inside the workspace.");
  }
  const realRoot = await realpathOrNull(root);
  const realTarget = await realpathOrNull(target);
  if (!realRoot || !realTarget) {
    return refuse("not_found", `${params.relPath ?? "/"} does not exist in that workspace.`);
  }
  if (!isPathWithinWorkspace(realRoot, realTarget)) {
    return refuse("invalid_workspace_path", "path must stay inside the workspace (a link out of it is refused).");
  }
  const stat = await fs.stat(realTarget).catch(() => null);
  if (!stat || (params.want === "file" ? !stat.isFile() : !stat.isDirectory())) {
    return refuse(
      params.want === "file" ? "not_a_file" : "not_a_folder",
      `${params.relPath ?? "/"} is not a ${params.want}.`,
    );
  }
  if (params.opener.actor === "agent") {
    // The same refusal the file-serving tools give an agent for a protected path (`serve_file`, `hosting`).
    try {
      await createAgentProtectedPathPolicy().assertPath({ path: realTarget, operation: "serve" });
    } catch (error) {
      if (error instanceof AgentProtectedPathError) {
        return refuse("protected_path", error.message);
      }
      throw error;
    }
  }
  const relative = path.relative(root, target).split(path.sep).join("/");
  return { ok: true, workspaceId, path: relative };
}

export type PageTabDeps = { listPages?: () => Promise<readonly Pick<AppPage, "id">[]> };

export type PanelSourceDeps = EmbedProbeDeps & AppTabDeps & PageTabDeps;

/** The access half: the parsed source, made canonical, or refused. */
export async function resolvePanelSource(
  kind: PanelTabKind,
  source: PanelSourceByKind[PanelTabKind],
  opener: PanelOpener,
  deps: PanelSourceDeps = {},
): Promise<ParsedPanelSource> {
  switch (kind) {
    case "file":
    case "flow":
    case "folder": {
      const s = source as { workspaceId: string; path?: string };
      const resolved = await resolveWorkspaceTarget({
        workspaceId: s.workspaceId,
        relPath: s.path,
        want: kind === "folder" ? "folder" : "file",
        opener,
      });
      if (!resolved.ok) {
        return resolved;
      }
      if (kind === "folder") {
        return {
          ok: true,
          source: resolved.path
            ? { workspaceId: resolved.workspaceId, path: resolved.path }
            : { workspaceId: resolved.workspaceId },
        };
      }
      const lines = kind === "file" ? (source as PanelFileSource) : null;
      return {
        ok: true,
        source: {
          workspaceId: resolved.workspaceId,
          path: resolved.path,
          ...(lines?.line ? { line: lines.line } : {}),
          ...(lines?.lineEnd ? { lineEnd: lines.lineEnd } : {}),
        },
      };
    }
    case "url": {
      const s = source as PanelUrlSource;
      let workspaceId = s.workspaceId;
      if (workspaceId && opener.actor === "agent") {
        // The workspace whose changes reload the tab: one the agent may use.
        try {
          workspaceId = (await requireWorkspaceAccess(workspaceId, opener.workspace, "use")).workspace.id;
        } catch (error) {
          return refuse("workspace_access_refused", error instanceof Error ? error.message : String(error));
        }
      }
      if (s.url.startsWith("/")) {
        return { ok: true, source: { url: s.url, ...(workspaceId ? { workspaceId } : {}) } };
      }
      const check = await checkUrlEmbeddable(s.url, deps);
      return {
        ok: true,
        source: {
          url: s.url,
          ...(workspaceId ? { workspaceId } : {}),
          ...(check.embeddable ? {} : { blocked: check.blocked }),
        },
      };
    }
    case "browser":
    case "forge":
    case "provider-approval":
    case "card":
    case "todo":
      // Whether a card or a list is this chat's is checked by the service, which knows the chat (card-owner.ts, todo-source.ts).
      return { ok: true, source };
    case "team":
      return resolveTeamTab((source as { teamId: string }).teamId, opener);
    case "app": {
      if (opener.actor !== "agent") {
        return resolveAppTabSource(source as PanelAppSource, deps);
      }
      const chatProjectId =
        deps.chatProjectId === undefined ? resolveWorkspaceCallerProjectId(opener.workspace) : deps.chatProjectId;
      return resolveAppTabSource(source as PanelAppSource, { ...deps, chatProjectId });
    }
    case "page": {
      const { pageId } = source as PanelPageSource;
      const pages = deps.listPages ? await deps.listPages() : readAppPages();
      if (!pages.some((page) => page.id === pageId)) {
        return refuse("page_not_found", `There is no page "${pageId}".`);
      }
      return { ok: true, source: { pageId } };
    }
  }
}
