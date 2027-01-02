/**
 * Tool: hosting
 *
 * Mounts a directory inside a workspace at a GUID-routed public URL. Reuses
 * the existing /__files__ route so it works on every cluster/host without
 * any new ingress rules -- Traefik, k8s ingress, and bare-metal nginx all
 * already route /__files__ to the runtime:
 *
 *   /__files__/<guid>/<path...>
 *
 * The serve_file HTTP handler dispatches: if the token matches a site mount
 * here, it delegates to tryServeMountedSite() below; otherwise it falls
 * through to the ephemeral single-file logic. Token collisions are
 * astronomically unlikely (16-byte random hex on both sides).
 *
 * Use for sites a panels file tab cannot show: run-time fetches and module
 * imports, links between pages, storage, forms or pop-ups, results posted
 * back into chat, or a link to share (a file tab runs an HTML page with its
 * own CSS, JS and pictures, sandboxed). Lighter than the full
 * `website-builder` dev-server workflow when you just want to host static
 * files the agent has written into a workspace.
 *
 * Security model: the 128-bit GUID in the path IS the access token, same as
 * serve_file. Anyone with the URL can fetch. Pair with iframe `sandbox`
 * and CSP on the embedding side if untrusted JS is a concern; the route
 * itself serves whatever the agent wrote into the workspace.
 *
 * Persistence: mounts are stored in `<stateDir>/site-mounts.json` and survive
 * runtime restart. Pass `ttlMinutes` to auto-expire; omit for indefinite.
 */

import * as crypto from "crypto";
import * as fs from "fs/promises";
import type { IncomingHttpHeaders, ServerResponse } from "http";
import * as path from "path";
import { isRestoreHoldActive } from "../../backup/restore-roots.js";
import { LEGACY_HOST_SITE_SHIM_FILE, LEGACY_HOST_SITE_SHIM_GLOBAL } from "../../canon/legacy-names.js";
import { HOST_SITE_POST_TOKEN_HEADER, legacyWireHeaderNames, readWireHeader } from "../../canon/wire-headers.js";
import {
  contentOriginLocation,
  hostedDocumentPolicy,
  resolveContentOrigin,
  type HostedDelivery,
} from "../../gateway/content-origin.js";
import {
  createPluginSubagentBackend,
  createLoopbackGatewaySubagentBackend,
  shouldFallbackToLoopbackSubagent,
  type SubagentBackend,
} from "../../gateway/loopback/subagent-backend.js";
import { resolvePublicOrigin } from "../../gateway/public-url.js";
import {
  AgentProtectedPathError,
  dropKeptAgentProtectedPathPolicy,
  keptAgentProtectedPathPolicy,
} from "../../infra/agent-protected-path.js";
import { writeFileAtomic } from "../../infra/atomic-write.js";
import { openFileWithinRoot } from "../../infra/fs-safe.js";
import { isPathInside } from "../../infra/path-guards.js";
import { createPlayerOneAdminClientFromEnv } from "../../platform/player-one-admin/client.js";
import type {
  HostAppEnsureSpec,
  HostAppLaunchOptions,
  HostAppMountSummary,
  HostAppReconcileOptions,
  HostAppRuntimeInfo,
} from "../../plugins/host-apps-bridge.js";
import { isCrossedContentPath } from "../../sharing/paths.js";
import { requireWorkspaceBasePathAccess, type WorkspaceCallerContext } from "../../workspaces/access.js";
import { workspaceGet } from "../../workspaces/manager.js";
import { namesSecretBearingFile } from "../../workspaces/protected-names.js";
import { listDiscoverableProviderSnapshots } from "../providers/discovery-cache.js";
import {
  describePublicUrl,
  ensureStableBinding,
  liveBindingsFor,
  releasePublicAllocation,
  uncheckedBinding,
} from "./host-app/player-one-admin-binding.js";
import { isHostAppProcessAlive } from "./host-app/process-alive.js";
import { parseLoopbackRouterPort, shouldAutostart } from "./host-app/reconciler.js";
import { resolveHostAppStatus } from "./host-app/status.js";
import {
  appLogs,
  appRuntime,
  defaultSpawn,
  launchApp,
  restartApp,
  stopApp,
  type SupervisorDeps,
} from "./host-app/supervisor.js";
import type { AppSpec, AppState, AppUrlBinding, SiteKind } from "./host-app/types.js";
import { DEFAULT_RESPAWN_POLICY } from "./host-app/types.js";
import { guessSiteFileMime } from "./host-site-mime.js";
import { withHostedPageHead } from "./host-site-page-head.js";
import { withPageTransitions } from "./host-site-page-transitions.js";

// ── Types ────────────────────────────────────────────────────────────────

interface SiteMount {
  id: string;
  workspaceId: string;
  /** Path inside the workspace, POSIX-style, no leading slash. Empty = workspace root. */
  dirPath: string;
  name?: string;
  createdAt: number;
  /** Epoch ms; absent = no expiry. */
  expiresAt?: number;

  /**
   * Optional interactive-page wiring. When present, the mount exposes:
   *   GET  /__files__/<id>/__1p.js      -- generated JS shim, token baked in
   *   POST /__files__/<id>/__post__    -- accepts JSON, injects into the
   *                                       owning session as a real turn
   * Captured at mount time so the post can address exactly one session.
   */
  postToken?: string;
  /** sessionKey of the agent that minted the mount (target for injection). */
  ownerSessionKey?: string;
  /** agentId of the owning agent (logged for audit). */
  ownerAgentId?: string;
  /**
   * The operator extension (plugin id) that made this app through `ensureHostApp` (T-992c9b4b8aec). Such a row has no
   * workspace, so the `hosting` tool's workspace check refuses every agent action on it; only its extension removes it.
   */
  operatorOwner?: string;

  // ── Permanent-hosting extension ──────────────────────────────────────────
  // A mount with no `kind` was written by pre-feature code -> treat as
  // "static" (back-compat) and counts as a legacy entry for the one-time
  // migration nudge (see hostSiteMigrationStatus).
  /** "static" = served files; "app" = a supervised process. Absent ⇒ "static". */
  kind?: SiteKind;
  /** Permanent sites are exempt from TTL pruning; permanent apps autostart on boot. */
  permanent?: boolean;
  /** Present only when kind === "app": the durable managed-process spec. */
  app?: AppSpec;
  /** Durable lifecycle/failure state for an app (the live pid lives in memory, not here). */
  appState?: AppState;
}

// ── State (file-backed, lazy-loaded, cached on globalThis) ───────────────

const STATE_FILENAME = "site-mounts.json";
const HOST_APP_BOOT_RECONCILER_KEY = Symbol.for("player-one.host-app.boot-reconciler-started");

interface GlobalState {
  __hostSiteStateDir?: string;
  __hostSiteMounts?: Map<string, SiteMount>;
  /** Last observed on-disk stat of `site-mounts.json` for drift detection in management reads. */
  __hostSiteMountsStat?: { mtimeMs: number; size: number } | null;
  /** In-flight registry read; see loadMounts. */
  __hostSiteMountsInflight?: Promise<Map<string, SiteMount>>;
  /** PlayerOnePluginApi captured at boot so the POST handler can wake agents. */
  __hostSiteApi?: any;
  /** Tail of the registry write queue; see persistMounts. */
  __hostSiteWriteChain?: Promise<void>;
  /** Last registry fault logged, so a persistent one cannot flood the log. */
  __hostSiteLastFault?: { signature: string; atMs: number; suppressed: number };
  /** True once this boot's host-app autostart pass has completed. */
  __hostAppAutostartDone?: boolean;
  /** Legacy global flag shared with boot tests and in-process SIGUSR1 reloads. */
  __hostAppReconcilerStarted?: boolean;
}

function g(): GlobalState {
  return globalThis as unknown as GlobalState;
}

function statePath(): string {
  const dir = g().__hostSiteStateDir;
  if (!dir) {
    throw new Error("host-site: state dir not initialised (call initHostSite first)");
  }
  return path.join(dir, STATE_FILENAME);
}

function warnHosting(message: string): void {
  const logger = g().__hostSiteApi?.logger;
  if (typeof logger?.warn === "function") {
    logger.warn(message);
  } else {
    console.warn(message);
  }
}

/** How long an unchanged registry fault stays quiet after being logged once. */
const FAULT_LOG_INTERVAL_MS = 60_000;

/**
 * Log a registry fault without letting a persistent one flood the log.
 *
 * The read retries on every call now, so a volume that stays broken under load
 * would otherwise write a line per request and bury everything else at exactly
 * the moment someone is reading the log. A fault that differs from the last one
 * always logs; an unchanged one logs at most once a minute and carries the
 * number of occurrences it stands for, so the rate is still visible.
 */
function warnRegistryFault(action: string, err: unknown): void {
  const gs = g();
  const reason = err instanceof Error ? err.message : String(err);
  // statePath() throws when the state dir is unset, and swapping the real cause
  // for that would be the worst possible moment to lose it.
  const where = gs.__hostSiteStateDir
    ? path.join(gs.__hostSiteStateDir, STATE_FILENAME)
    : "(state dir not initialised)";
  const signature = `${action}|${where}|${reason}`;
  const last = gs.__hostSiteLastFault;
  const now = Date.now();
  if (last?.signature === signature && now - last.atMs < FAULT_LOG_INTERVAL_MS) {
    last.suppressed += 1;
    return;
  }
  const repeated =
    last?.signature === signature && last.suppressed > 0 ? ` (and ${last.suppressed} more since the last line)` : "";
  gs.__hostSiteLastFault = { signature, atMs: now, suppressed: 0 };
  warnHosting(`[player-one] hosting: registry ${action} failed at ${where}: ${reason}${repeated}`);
}

/**
 * Read and parse the registry, or throw.
 *
 * An absent file is the one benign outcome: a fresh instance has never hosted
 * anything, and an empty registry is the true answer. Every other fault -- a
 * permission error while the volume is still being chowned, EMFILE under boot
 * pressure, EIO, a document that will not parse -- means we do not know what is
 * registered, which is not the same fact and must not be reported as one.
 */
async function readMountsFile(): Promise<{
  map: Map<string, SiteMount>;
  stat: { mtimeMs: number; size: number } | null;
}> {
  const map = new Map<string, SiteMount>();
  const filePath = statePath();
  let raw: string;
  let stat: { mtimeMs: number; size: number } | null = null;
  try {
    raw = await fs.readFile(filePath, "utf-8");
    const s = await fs.stat(filePath).catch(() => undefined);
    if (s) {
      stat = { mtimeMs: s.mtimeMs, size: s.size };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { map, stat: null };
    }
    throw err;
  }
  const obj = JSON.parse(raw) as Record<string, unknown>;
  for (const [id, entry] of Object.entries(obj)) {
    if (entry && typeof entry === "object" && typeof (entry as SiteMount).workspaceId === "string") {
      map.set(id, entry as SiteMount);
    }
  }
  return { map, stat };
}

async function loadMounts(): Promise<Map<string, SiteMount>> {
  const gs = g();
  const cached = gs.__hostSiteMounts;
  if (cached) {
    return cached;
  }
  const inflight = gs.__hostSiteMountsInflight;
  if (inflight) {
    return inflight;
  }
  const run = readMountsFile().then(
    ({ map, stat }) => {
      gs.__hostSiteMounts = map;
      gs.__hostSiteMountsStat = stat;
      gs.__hostSiteMountsInflight = undefined;
      return map;
    },
    (err: unknown) => {
      gs.__hostSiteMountsInflight = undefined;
      warnRegistryFault("read", err);
      throw err;
    },
  );
  gs.__hostSiteMountsInflight = run;
  return run;
}

/**
 * Re-read `site-mounts.json` for management reads (`hosting list`,
 * `listHostApps`) if another writer modified the file on disk since we last
 * read or wrote it. Keeps hot-path static file serving (`loadMounts`) zero-stat.
 */
async function loadMountsFreshForManagement(): Promise<Map<string, SiteMount>> {
  const gs = g();
  const cached = gs.__hostSiteMounts;
  if (!cached) {
    return loadMounts();
  }
  try {
    const s = await fs.stat(statePath());
    const prev = gs.__hostSiteMountsStat;
    if (!prev || prev.mtimeMs !== s.mtimeMs || prev.size !== s.size) {
      // Mutate the existing cached Map in place so any in-flight holder
      // (such as a concurrent boot reconcile) cannot later persist a stale Map
      // over an outside writer's update.
      const { map: fresh, stat } = await readMountsFile();
      cached.clear();
      for (const [k, v] of fresh) {
        cached.set(k, v);
      }
      gs.__hostSiteMountsStat = stat;
      return cached;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return cached;
    }
  }
  return cached;
}

/**
 * Write the registry to disk, serialised behind a single queue.
 *
 * Concurrent callers are the normal case, not the edge case: every managed app's
 * exit handler persists its own appState, so a runtime shutdown or a restart sweep
 * fires several of these into the same tick, and a TTL eviction can land mid-request
 * on top. Queueing keeps each write whole and ordered -- unserialised writers would
 * interleave into a lost update instead. Rejections propagate to awaiting callers;
 * the stored tail is neutralised so one failure can't poison later writes.
 */
async function persistMounts(map: Map<string, SiteMount>): Promise<void> {
  const gs = g();
  const run = (gs.__hostSiteWriteChain ?? Promise.resolve()).then(async () => {
    const obj: Record<string, SiteMount> = {};
    for (const [k, v] of map) {
      obj[k] = v;
    }
    const filePath = statePath();
    try {
      await writeFileAtomic(filePath, JSON.stringify(obj, null, 2) + "\n");
      const s = await fs.stat(filePath).catch(() => undefined);
      if (s) {
        gs.__hostSiteMountsStat = { mtimeMs: s.mtimeMs, size: s.size };
      }
    } catch (err) {
      // Every writer funnels through here, so this is the one place a failed
      // persist can be reported. Callers still get the rejection; without this
      // line, a mount that never reached disk is only visible to whoever asked
      // for it, and reappears as "my site vanished on restart".
      warnRegistryFault("write", err);
      throw err;
    }
  });
  gs.__hostSiteWriteChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Call once during plugin register() so the first HTTP request doesn't race the file load. */
export function initHostSite(stateDir: string, api?: any): void {
  g().__hostSiteStateDir = stateDir;
  if (api) {
    g().__hostSiteApi = api;
  }
  // Warm the cache so the first request doesn't pay for the read. A fault here
  // is already logged and retried on the next call, so it must not escape as an
  // unhandled rejection out of register().
  void loadMounts().catch(() => undefined);
}

// ── One-time migration nudge ───────────────────────────────────────────────
// Sites created before permanent hosting won't autostart. We surface a ONE-TIME
// alert (via the `list` action) so the agent can guide the operator through
// promoting the ones they want permanent. A marker file records that the check
// is done. NEW INSTALLS never see it: an empty registry self-marks done.

const MIGRATION_MARKER_FILENAME = ".host-site-migration-v1.json";

function migrationMarkerPath(): string {
  const dir = g().__hostSiteStateDir;
  if (!dir) {
    throw new Error("host-site: state dir not initialised (call initHostSite first)");
  }
  return path.join(dir, MIGRATION_MARKER_FILENAME);
}

async function migrationMarkerExists(): Promise<boolean> {
  try {
    await fs.access(migrationMarkerPath());
    return true;
  } catch {
    return false;
  }
}

async function writeMigrationMarker(note: string): Promise<void> {
  const body = JSON.stringify({ migratedAt: new Date().toISOString(), note }, null, 2) + "\n";
  await writeFileAtomic(migrationMarkerPath(), body);
}

export interface MigrationStatus {
  /** True only when there are pre-feature hosting records to migrate. */
  needed: boolean;
  /** How many legacy (pre-feature) mounts were found. */
  legacyCount: number;
}

/**
 * One-time check: are there hosted sites created BEFORE permanent hosting
 * existed (entries with no `kind`)? If so, the agent should guide the operator
 * through promoting the ones they want permanent. A fresh install (empty
 * registry) or a registry where every entry already carries `kind` silently
 * self-marks as migrated, so this NEVER fires on a new install.
 */
export async function hostSiteMigrationStatus(): Promise<MigrationStatus> {
  if (await migrationMarkerExists()) {
    return { needed: false, legacyCount: 0 };
  }
  const map = await loadMounts();
  const legacyCount = [...map.values()].filter((m) => m.kind === undefined).length;
  if (map.size === 0 || legacyCount === 0) {
    // New install, or every record is already current -> nothing to migrate.
    await writeMigrationMarker(
      map.size === 0 ? "fresh install: no legacy hosting records" : "all hosting records already current",
    );
    return { needed: false, legacyCount: 0 };
  }
  return { needed: true, legacyCount };
}

/**
 * Acknowledge the migration after the operator has been guided: stamp every
 * legacy (kind-less) mount as an explicit static mount and write the marker so
 * the alert never fires again.
 */
export async function ackHostSiteMigration(): Promise<{ stamped: number }> {
  const map = await loadMounts();
  let stamped = 0;
  for (const mount of map.values()) {
    if (mount.kind === undefined) {
      mount.kind = "static";
      stamped++;
    }
  }
  if (stamped > 0) {
    await persistMounts(map);
  }
  await writeMigrationMarker(`operator-guided migration: stamped ${stamped} legacy mount(s) as static`);
  return { stamped };
}

/** Test-only: clear the in-memory caches so a fresh state dir can be loaded. */
export function __resetHostSiteStateForTests(): void {
  const gs = g();
  gs.__hostSiteMounts = undefined;
  gs.__hostSiteMountsStat = undefined;
  gs.__hostSiteMountsInflight = undefined;
  gs.__hostSiteLastFault = undefined;
  gs.__hostAppAutostartDone = undefined;
  gs.__hostAppReconcilerStarted = undefined;
  delete (globalThis as Record<PropertyKey, unknown>)[HOST_APP_BOOT_RECONCILER_KEY];
  dropKeptAgentProtectedPathPolicy();
  gs.__hostSiteStateDir = undefined;
  gs.__hostSiteApi = undefined;
}

async function getMount(id: string): Promise<SiteMount | undefined> {
  const map = await loadMounts();
  const mount = map.get(id);
  if (!mount) {
    return undefined;
  }
  if (mount.expiresAt && mount.expiresAt < Date.now()) {
    map.delete(id);
    // Fire-and-forget: the eviction already applies in memory, and a request
    // must not fail because the registry write did. Next persist re-tries it.
    void persistMounts(map).catch((err) => {
      console.warn(`[player-one] hosting: failed to persist expiry of ${id}: ${String(err)}`);
    });
    return undefined;
  }
  return mount;
}

// ── HTTP handler ─────────────────────────────────────────────────────────

/**
 * A mount's `dirPath` names a directory inside its workspace: empty for the
 * workspace root, otherwise relative, with no `..` segment and no drive or
 * leading slash. A registry entry that says anything else serves nothing.
 */
function isContainedMountDirPath(dirPath: unknown): dirPath is string {
  if (typeof dirPath !== "string") {
    return false;
  }
  if (dirPath === "") {
    return true;
  }
  if (
    dirPath.includes("\0") ||
    dirPath.includes("\\") ||
    /^[A-Za-z]:/.test(dirPath) ||
    path.posix.isAbsolute(dirPath)
  ) {
    return false;
  }
  return !path.posix.normalize(dirPath).split("/").includes("..");
}

/**
 * The real directory a mount serves, or undefined when it is not inside its
 * workspace. `dirPath` must pass `isContainedMountDirPath`, and the directory
 * it names, links followed, must still be inside the workspace's real root: a
 * link in the workspace that leads out of it is refused, at mount time and on
 * every request.
 */
async function resolveMountRoot(workspaceRoot: string, dirPath: unknown): Promise<string | undefined> {
  if (!isContainedMountDirPath(dirPath)) {
    return undefined;
  }
  try {
    const workspaceReal = await fs.realpath(workspaceRoot);
    const rootReal = await fs.realpath(path.resolve(workspaceRoot, dirPath || "."));
    return isPathInside(workspaceReal, rootReal) ? rootReal : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Why the agent file policy keeps a path off the web, or undefined when it may
 * be served. The gateway's own stores (config, credentials, pairing, sessions,
 * vault, environment files) stay private even when a workspace contains them,
 * as they do for serve_file. Hardlinked files are served as before. A page
 * load asks once per asset, so the check uses the kept policy.
 */
/**
 * Whether a real path sits in content that crossed from another instance (a
 * share member's incoming send, the A2A transfer inbox), measured from the
 * workspace's real root: hosting never serves it and never mounts inside it,
 * so a member's `index.html` cannot run on the gateway origin (finding 17).
 */
async function crossedContentInWorkspace(workspaceRoot: string, realPath: string): Promise<boolean> {
  try {
    const workspaceReal = await fs.realpath(workspaceRoot);
    const relative = path.relative(workspaceReal, realPath);
    return relative !== "" && !relative.startsWith("..") && isCrossedContentPath(relative.split(path.sep).join("/"));
  } catch {
    return true;
  }
}

/**
 * Whether a path sits inside a secret-bearing segment (`.git`, `.ssh`, `.env*`,
 * `.npmrc`) measured from the workspace's real root rather than only from the
 * mount root, so mounting a secret-bearing directory directly (or through a
 * workspace link) never hides those segments from the check.
 */
async function secretBearingInWorkspace(workspaceRoot: string, targetPath: string): Promise<boolean> {
  try {
    const workspaceReal = await fs.realpath(workspaceRoot);
    if (!isPathInside(workspaceReal, targetPath)) {
      return true;
    }
    const relative = path.relative(workspaceReal, targetPath);
    return relative !== "" && namesSecretBearingFile(relative);
  } catch {
    return true;
  }
}

async function protectedFromServing(realPath: string): Promise<string | undefined> {
  try {
    await keptAgentProtectedPathPolicy().assertPath({ path: realPath, operation: "serve" }, { allowHardlinks: true });
    return undefined;
  } catch (error) {
    if (error instanceof AgentProtectedPathError) {
      return error.message;
    }
    // A policy that could not resolve the stores is not kept: the caller
    // refuses this request, and the next one builds the policy again.
    dropKeptAgentProtectedPathPolicy();
    throw error;
  }
}

/**
 * Dispatch hook called from serve_file's HTTP handler. If the token is a site
 * mount, serve the requested sub-path and return true. If not a site mount,
 * return false so the caller can fall through to ephemeral-file logic.
 *
 *  - token:   the GUID parsed from /__files__/<token>/<...rest>
 *  - restRaw: the remainder of the URL path after the token (may start with
 *             "/" or be empty). The leading slash is required for relative
 *             asset hrefs to resolve correctly; if missing, we redirect.
 *  - urlPath: the full request pathname (used for the trailing-slash redirect).
 */
export async function tryServeMountedSite(
  token: string,
  restRaw: string | undefined,
  urlPath: string,
  res: any,
  delivery: HostedDelivery,
  requestUrl: string = urlPath,
): Promise<boolean> {
  const mount = await getMount(token);
  if (!mount) {
    return false;
  }

  // A site is the agent's script, so it lives on the content host, whole:
  // asked for anywhere else, every path of it is sent there.
  if (delivery.kind === "redirect") {
    res.writeHead(307, { Location: contentOriginLocation(delivery.origin, requestUrl), "Cache-Control": "no-store" });
    res.end();
    return true;
  }
  // Sandboxed, the page's origin is opaque, so its own fetches and module
  // scripts reach the mount cross-origin. A mount's files are readable by
  // anyone holding the link already, and no credential rides these requests.
  const sandboxCors: Record<string, string> =
    delivery.kind === "sandboxed" ? { "Access-Control-Allow-Origin": "*" } : {};

  // /__files__/<token> without a trailing slash: relative refs in the served
  // HTML would resolve against /__files__/, not /__files__/<token>/. Redirect.
  if (restRaw === undefined || restRaw === "") {
    res.writeHead(301, { Location: urlPath.replace(/\/?$/, "/") });
    res.end();
    return true;
  }

  const ws = await workspaceGet(mount.workspaceId);
  if (!ws || !ws.localPath) {
    res.writeHead(410, { "Content-Type": "text/plain" });
    res.end("workspace gone");
    return true;
  }

  const root = await resolveMountRoot(ws.localPath, mount.dirPath);
  if (!root) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("mount is not inside its workspace");
    return true;
  }
  let rel = decodeURIComponent(restRaw).replace(/^\/+/, "");
  if (!rel || rel.endsWith("/")) {
    rel = path.posix.join(rel, "index.html");
  }

  // Synthetic interactive-page paths (always virtual, never hit disk):
  //   __1p.js      -- the JS shim, with this mount's post-token baked in, and
  //                   the older build's name for it (HOST_SITE_SHIMS)
  //   __post__     -- POST endpoint; GET returns 405
  const shimGlobal = HOST_SITE_SHIMS.get(rel);
  if (shimGlobal) {
    const js = buildPlayerOneShim(mount, shimGlobal);
    res.writeHead(200, {
      ...sandboxCors,
      "Content-Type": "application/javascript; charset=utf-8",
      "Content-Length": Buffer.byteLength(js, "utf-8"),
      "Cache-Control": "no-cache",
    });
    res.end(js);
    return true;
  }
  if (rel === "__post__") {
    res.writeHead(405, { "Content-Type": "text/plain", Allow: "POST" });
    res.end("POST only");
    return true;
  }

  const target = path.resolve(root, rel);

  if (!isPathInside(root, target)) {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("bad path");
    return true;
  }
  if (
    namesSecretBearingFile(path.relative(root, target)) ||
    namesSecretBearingFile(mount.dirPath) ||
    (await secretBearingInWorkspace(ws.localPath, target))
  ) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("file not found");
    return true;
  }

  let data: Buffer;
  let servedPath = target;
  try {
    const stat = await fs.stat(target);
    if (stat.isDirectory()) {
      if (!rel.endsWith("/")) {
        res.writeHead(301, { Location: urlPath + "/" });
        res.end();
        return true;
      }
      servedPath = path.resolve(target, "index.html");
    }
    // Opened inside the mount's real root: a file that is a link, or whose
    // real path leads out of the mount, is not served. Hardlinks are served
    // as before (package managers link installed files). A protected store
    // answers as a missing file, whenever the mount was made. The secret
    // name rule is read again on the real path: a linked folder inside the
    // site (`x -> .git`) passes the request-path check but opens `.git/...`.
    const opened = await openFileWithinRoot({
      rootDir: root,
      relativePath: path.relative(root, servedPath),
      rejectHardlinks: false,
    });
    try {
      // `root` was proven inside the workspace before the open, which resolves it again by name: a folder on the way
      // swapped for a link since is followed there, so the file's own real path must still be inside it (#154).
      if (!isPathInside(root, opened.realPath)) {
        throw new Error("outside the mount");
      }
      if (
        namesSecretBearingFile(path.relative(root, opened.realPath)) ||
        (await secretBearingInWorkspace(ws.localPath, opened.realPath))
      ) {
        throw new Error("secret-bearing file");
      }
      if (await crossedContentInWorkspace(ws.localPath, opened.realPath)) {
        throw new Error("crossed content");
      }
      if (await protectedFromServing(opened.realPath)) {
        throw new Error("protected path");
      }
      data = await opened.handle.readFile();
    } finally {
      await opened.handle.close().catch(() => {});
    }
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("file not found");
    return true;
  }

  const contentType = guessSiteFileMime(servedPath);
  if (contentType.startsWith("text/html")) {
    data = withHostedPageHead(withPageTransitions(data));
  }
  res.writeHead(200, {
    ...sandboxCors,
    ...hostedDocumentPolicy(delivery, contentType),
    "Content-Type": contentType,
    "Content-Length": data.length,
    "Cache-Control": "no-cache",
  });
  res.end(data);
  return true;
}

// ── Interactive-page POST handler ────────────────────────────────────────

const MAX_POST_BYTES = 256 * 1024; // 256 KB JSON body cap

/** The shim a hosted page loads, and the global it defines (operator ruling 29). */
export const HOST_SITE_SHIM_FILE = "__1p.js";
export const HOST_SITE_SHIM_GLOBAL = "PlayerOne";

/**
 * Each shim file a page may load, with the global it defines. Pages an agent
 * wrote for an older build load that build's file and call its global (ruling
 * 45), so that name is served too, as the same shim under its old global.
 */
export const HOST_SITE_SHIMS: ReadonlyMap<string, string> = new Map([
  [HOST_SITE_SHIM_FILE, HOST_SITE_SHIM_GLOBAL],
  [LEGACY_HOST_SITE_SHIM_FILE, LEGACY_HOST_SITE_SHIM_GLOBAL],
]);

/**
 * The JS shim served at /__files__/<id>/__1p.js. The mount's post-token is
 * baked in at serve time (the page never sees the literal value -- it lives
 * inside a module-local var, not on window.PlayerOne itself). `globalName` is
 * one of HOST_SITE_SHIMS' globals, never a value from the request.
 */
export function buildPlayerOneShim(mount: SiteMount, globalName: string = HOST_SITE_SHIM_GLOBAL): string {
  const baseUrl = `/__files__/${mount.id}/`;
  const token = mount.postToken ?? "";
  const tokenJson = JSON.stringify(token);
  const baseJson = JSON.stringify(baseUrl);
  return `// Auto-generated by hosting for mount ${mount.id}
// Provides window.${globalName}: post a message back to the agent's chat session.
(function () {
  "use strict";
  var TOKEN = ${tokenJson};
  var BASE = ${baseJson};
  if (!TOKEN) {
    console.warn("[player-one] this mount was created without interactive-page wiring; posts will fail");
  }
  async function post(payload) {
    if (!payload || typeof payload !== "object") {
      throw new Error("${globalName}.post: payload must be an object");
    }
    var res = await fetch(BASE + "__post__", {
      method: "POST",
      credentials: "omit",
      headers: {
        "Content-Type": "application/json",
        ${JSON.stringify(HOST_SITE_POST_TOKEN_HEADER)}: TOKEN,
      },
      body: JSON.stringify(payload),
    });
    var body = null;
    try { body = await res.json(); } catch (_) { /* non-JSON error */ }
    if (!res.ok) {
      var msg = (body && body.message) || ("HTTP " + res.status);
      throw new Error("${globalName}.post: " + msg);
    }
    return body;
  }
  window.${globalName} = {
    /** Send a free-form message into the agent's chat as if the operator typed it. */
    message: function (text, data) { return post({ kind: "message", text: String(text || ""), data: data }); },
    /** Send a structured reply (e.g. answer to a question the agent asked via the page). */
    reply:   function (text, data) { return post({ kind: "reply",   text: String(text || ""), data: data }); },
    /** Raw post. payload must include { kind: "message" | "reply", text: string, data?: any }. */
    post: post,
  };
})();
`;
}

function isSameOrigin(req: any): boolean {
  // Reject cross-origin POSTs. The page is served same-origin (under the
  // runtime), so the Origin header should equal the runtime's own origin.
  // Browsers send Origin on every POST; missing Origin means non-browser or
  // very old client -- reject.
  const origin = req.headers?.origin;
  if (typeof origin !== "string" || !origin) {
    return false;
  }
  const host = req.headers?.host;
  if (typeof host !== "string" || !host) {
    return false;
  }
  // Origin: "<scheme>://<host>". The scheme must be http or https; the host
  // (with optional port) must match the Host header.
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return false;
    }
    return u.host === host;
  } catch {
    return false;
  }
}

/**
 * A post from a page served sandboxed (no content address): its origin is
 * opaque, so the browser sends `Origin: null`, and that is the one cross-origin
 * spelling admitted, only while pages are sandboxed. It still needs the mount's
 * post token, which only the page's own shim holds: anyone with the token
 * could load the page and post from it anyway.
 */
function postsFromSandboxedPage(req: { headers?: IncomingHttpHeaders }, delivery: HostedDelivery): boolean {
  return delivery.kind === "sandboxed" && req.headers?.origin === "null";
}

/**
 * The browser's check before a sandboxed page's shim posts (a JSON body and the
 * token header make the post a non-simple request). Answered for a mount's
 * `__post__` only; anything else falls through as before.
 */
export async function tryAnswerMountedSitePreflight(
  token: string,
  restRaw: string | undefined,
  req: { headers?: IncomingHttpHeaders },
  res: Pick<ServerResponse, "writeHead" | "end">,
  delivery: HostedDelivery,
): Promise<boolean> {
  if (!postsFromSandboxedPage(req, delivery) || (restRaw || "").replace(/^\/+/, "") !== "__post__") {
    return false;
  }
  if (!(await getMount(token))) {
    return false;
  }
  const allowHeaders = [
    "content-type",
    HOST_SITE_POST_TOKEN_HEADER,
    ...legacyWireHeaderNames(HOST_SITE_POST_TOKEN_HEADER),
  ];
  res.writeHead(204, {
    "Access-Control-Allow-Origin": "null",
    "Access-Control-Allow-Methods": "POST",
    "Access-Control-Allow-Headers": allowHeaders.join(", "),
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  });
  res.end();
  return true;
}

async function readBody(req: any, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("body_too_large"));
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", (err: Error) => reject(err));
  });
}

function jsonError(res: any, status: number, code: string, message: string): void {
  const body = JSON.stringify({ ok: false, error: code, message });
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body, "utf-8"),
  });
  res.end(body);
}

function jsonOk(res: any, data: Record<string, unknown>): void {
  const body = JSON.stringify({ ok: true, ...data });
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body, "utf-8"),
  });
  res.end(body);
}

/**
 * POST dispatch hook called from serve_file's HTTP handler when the request
 * method is POST. Returns true if handled (whether successfully or with an
 * error), false if the token isn't a site mount and the caller should fall
 * through.
 */
export async function tryServeMountedSitePost(
  token: string,
  restRaw: string | undefined,
  req: any,
  res: any,
  delivery: HostedDelivery,
): Promise<boolean> {
  const mount = await getMount(token);
  if (!mount) {
    return false;
  }
  const fromSandboxedPage = postsFromSandboxedPage(req, delivery);
  if (fromSandboxedPage) {
    res.setHeader?.("Access-Control-Allow-Origin", "null");
  }

  const rest = (restRaw || "").replace(/^\/+/, "");
  if (rest !== "__post__") {
    jsonError(res, 404, "not_found", "mount accepts POST only at /__post__");
    return true;
  }

  if (!mount.postToken || !mount.ownerSessionKey) {
    jsonError(res, 409, "not_interactive", "this mount was created without interactive-page wiring");
    return true;
  }

  if (!fromSandboxedPage && !isSameOrigin(req)) {
    jsonError(res, 403, "bad_origin", "cross-origin posts are not allowed");
    return true;
  }

  // The header under its older name too: a page opened before the upgrade
  // still runs the shim it loaded then.
  const headerToken = readWireHeader((name) => req.headers?.[name], HOST_SITE_POST_TOKEN_HEADER);
  if (!headerToken) {
    jsonError(res, 401, "missing_token", `${HOST_SITE_POST_TOKEN_HEADER} header required`);
    return true;
  }
  // Constant-time compare to avoid timing side-channels (overkill given the
  // GUID gate already protects us, but cheap and right).
  const a = Buffer.from(headerToken);
  const b = Buffer.from(mount.postToken);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    jsonError(res, 403, "bad_token", "post token does not match this mount");
    return true;
  }

  let body: Buffer;
  try {
    body = await readBody(req, MAX_POST_BYTES);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "body_read_failed";
    if (msg === "body_too_large") {
      jsonError(res, 413, "too_large", `body exceeds ${MAX_POST_BYTES} bytes`);
    } else {
      jsonError(res, 400, "bad_body", msg);
    }
    return true;
  }

  let payload: { kind?: unknown; text?: unknown; data?: unknown };
  try {
    payload = JSON.parse(body.toString("utf-8"));
  } catch {
    jsonError(res, 400, "bad_json", "body must be JSON");
    return true;
  }

  const kind = payload?.kind === "reply" ? "reply" : payload?.kind === "message" ? "message" : null;
  if (!kind) {
    jsonError(res, 400, "bad_kind", 'kind must be "message" or "reply"');
    return true;
  }
  const text = typeof payload?.text === "string" ? payload.text : "";

  // Format the injected turn. Free-form 'message' kind lands as a plain user
  // turn so the agent treats it like normal chat input. The 'reply' kind
  // wraps with the [[e:web-page-reply]] marker convention so the agent shape
  // can recognise a structured response from a hosted page it created.
  let injectedMessage: string;
  if (kind === "message") {
    injectedMessage = text.trim() || "(empty message from hosted page)";
    if (payload.data !== undefined) {
      injectedMessage += `\n\n[data from page]\n\`\`\`json\n${JSON.stringify(payload.data, null, 2)}\n\`\`\``;
    }
  } else {
    const dataBlock =
      payload.data !== undefined ? `\n\n\`\`\`json\n${JSON.stringify(payload.data, null, 2)}\n\`\`\`` : "";
    injectedMessage = `[[e:web-page-reply mount=${mount.id}]]\n${text}${dataBlock}`;
  }

  // HTTP route handlers run outside a runtime request scope, so the
  // in-process subagent backend will throw "subagent methods are only
  // available during a runtime request". Same pattern injectMessageIntoSession
  // uses for the flow-runtime injectIntoSession verb: try the in-process
  // backend, fall back to a loopback runtime connection that re-enters with
  // a proper scope.
  const idempotencyKey = `hosting_post_${mount.id}_${crypto.randomBytes(8).toString("hex")}`;
  const runRequest = {
    sessionKey: mount.ownerSessionKey,
    message: injectedMessage,
    deliver: false,
    idempotencyKey,
  };

  let backend: SubagentBackend | undefined;
  try {
    backend = await openOwnerSessionBackend();
    try {
      await backend.run(runRequest);
    } catch (err) {
      if (backend.kind !== "plugin-runtime" || !shouldFallbackToLoopbackSubagent(err)) {
        throw err;
      }
      await backend.close().catch(() => undefined);
      backend = await createLoopbackGatewaySubagentBackend();
      await backend.run(runRequest);
    }
    jsonOk(res, { kind, injected: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnHosting(`[hosting] post inject failed for mount ${mount.id}: ${msg}`);
    jsonError(res, 502, "inject_failed", msg);
  } finally {
    await backend?.close().catch(() => undefined);
  }
  return true;
}

/**
 * The backend that lands a turn in a mount's owner session: the in-process
 * subagent runtime when the api captured at boot carries one, else the
 * loopback gateway connection straight away. The post bridge used to answer
 * 503 "host-site API not initialised" whenever the api had no runtime, and
 * since the HTTP routes became core registrations (plugin-migration chunk 23)
 * the api they passed was a recorder with no runtime at all, so every
 * interactive mount's `__post__` failed that way from v0.3.255 on (local-ai
 * #4). The loopback is the path that always worked from a route handler
 * anyway: a handler has no request scope, which the in-process backend needs.
 */
async function openOwnerSessionBackend(): Promise<SubagentBackend> {
  const api = g().__hostSiteApi;
  if (api?.runtime?.subagent?.run) {
    return createPluginSubagentBackend(api);
  }
  return await createLoopbackGatewaySubagentBackend();
}

// ── Managed-app supervisor wiring ──────────────────────────────────────────
// The supervisor (host-app/supervisor.ts) owns volatile runtime state; these
// deps connect it to the registry, workspace cwd resolution, and owner notices.

async function resolveAppCwd(m: {
  app?: AppSpec;
  workspaceId?: string;
  dirPath?: string;
}): Promise<string | undefined> {
  if (m.app?.cwd) {
    return m.app.cwd;
  }
  if (!m.workspaceId) {
    return undefined;
  }
  const ws = await workspaceGet(m.workspaceId);
  if (!ws?.localPath) {
    return undefined;
  }
  return m.dirPath ? path.resolve(ws.localPath, m.dirPath) : ws.localPath;
}

async function resolveAppWorkspaceRoot(m: { workspaceId?: string }): Promise<string | undefined> {
  if (!m.workspaceId) {
    return undefined;
  }
  const ws = await workspaceGet(m.workspaceId);
  return ws?.localPath;
}

/**
 * The registry for a durable-state write, or undefined if it cannot be read.
 *
 * Both callers below run from the supervisor's process-exit handler, which is
 * fired without a catch: a throw there becomes an unhandled rejection and takes
 * the respawn path with it. Recording an app's status is best-effort by nature
 * (the live pid is in memory, and the next boot reconciles), so an unreadable
 * registry is logged and skipped here rather than propagated.
 */
async function mountsForBestEffortWrite(context: string): Promise<Map<string, SiteMount> | undefined> {
  try {
    return await loadMounts();
  } catch {
    warnHosting(`[player-one] hosting: skipped ${context} while the registry is unreadable`);
    return undefined;
  }
}

function applyAppStatePatch(mount: SiteMount, patch: Partial<AppState>): void {
  const merged = { ...mount.appState, ...patch } as Record<string, unknown>;
  for (const [k, v] of Object.entries(merged)) {
    if (v === undefined) {
      delete merged[k];
    }
  }
  mount.appState = merged as unknown as AppState;
}

/** Merge a patch onto a mount's durable appState. */
async function setAppState(id: string, patch: AppState): Promise<void> {
  // Never overwrite a live running process's registry entry with failed/crashed/stopped.
  if (patch.status !== "running" && patch.status !== "starting" && appRuntime(id).running) {
    warnHosting(
      `[player-one] hosting: refused to persist status "${patch.status}" for ${id} while its supervised process is still running`,
    );
    return;
  }
  const map = await mountsForBestEffortWrite(`app-state update for ${id}`);
  const m = map?.get(id);
  if (!map || !m) {
    return;
  }
  applyAppStatePatch(m, patch);
  await persistMounts(map);
}

/** Persist a mount's stable public URL binding. */
async function setAppUrlBinding(id: string, urlBinding: AppUrlBinding): Promise<void> {
  const map = await mountsForBestEffortWrite(`URL binding update for ${id}`);
  const m = map?.get(id);
  if (!map || !m?.app) {
    return;
  }
  m.app.urlBinding = urlBinding;
  await persistMounts(map);
}

/** Inject a plain notice into the owning chat session (best-effort). */
async function injectOwnerNotice(ownerSessionKey: string | undefined, text: string): Promise<void> {
  if (!ownerSessionKey) {
    return;
  }
  const runRequest = {
    sessionKey: ownerSessionKey,
    message: text,
    deliver: false,
    idempotencyKey: `host_app_notice_${crypto.randomBytes(8).toString("hex")}`,
  };
  let backend: SubagentBackend | undefined;
  try {
    backend = await openOwnerSessionBackend();
    try {
      await backend.run(runRequest);
    } catch (err) {
      if (backend.kind !== "plugin-runtime" || !shouldFallbackToLoopbackSubagent(err)) {
        throw err;
      }
      await backend.close().catch(() => undefined);
      backend = await createLoopbackGatewaySubagentBackend();
      await backend.run(runRequest);
    }
  } catch (err) {
    warnHosting(`[hosting] owner notice failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await backend?.close().catch(() => undefined);
  }
}

function supervisorDeps(): SupervisorDeps {
  return {
    spawn: defaultSpawn,
    resolveCwd: (m) => resolveAppCwd(m),
    resolveWorkspaceRoot: (m) => resolveAppWorkspaceRoot(m),
    resolveMount: (id) => g().__hostSiteMounts?.get(id),
    persistAppState: setAppState,
    notifyOwner: async (m, msg) => {
      const full = (await loadMounts()).get(m.id);
      await injectOwnerNotice(full?.ownerSessionKey, msg);
    },
    now: () => Date.now(),
    random: () => Math.random(),
    log: (msg) => g().__hostSiteApi?.logger?.info?.(msg),
  };
}

const HOSTED_SITE_PATH = /^\/__files__\/([^/]+)/;
const SAME_SITE_BASE = "http://same-site.invalid";

/** The site an address names: a path on this site, or one on this instance's own content or public address. */
function siteIdOfAddress(address: string): string | undefined {
  let url: URL;
  try {
    url = new URL(address, SAME_SITE_BASE);
  } catch {
    return undefined;
  }
  const siteId = HOSTED_SITE_PATH.exec(url.pathname)?.[1];
  if (!siteId) {
    return undefined;
  }
  const own = address.startsWith("/") ? [SAME_SITE_BASE] : [resolveContentOrigin(), resolvePublicOrigin()];
  return own.includes(url.origin) ? siteId : undefined;
}

/**
 * The folder behind a hosted site's address, relative to its workspace ("" for the root). Undefined for an address of
 * no site of that workspace, and for a site that would not be served: expired, or led out of the workspace by a link.
 */
export async function hostedSiteFolder(address: string, workspaceId: string): Promise<string | undefined> {
  const siteId = siteIdOfAddress(address);
  const mount = siteId ? await getMount(siteId) : undefined;
  if (!mount || mount.kind === "app" || mount.workspaceId !== workspaceId) {
    return undefined;
  }
  const workspace = await workspaceGet(workspaceId);
  if (!workspace?.localPath || !(await resolveMountRoot(workspace.localPath, mount.dirPath))) {
    return undefined;
  }
  const folder = path.posix.normalize(mount.dirPath).replace(/\/+$/, "");
  return folder === "." ? "" : folder;
}

/** Read durable `kind === "app"` entries from `site-mounts.json`, reconciled against live supervisor truth. */
export async function listHostApps(): Promise<HostAppMountSummary[]> {
  const map = await loadMountsFreshForManagement();
  const out: HostAppMountSummary[] = [];
  let reconciled = false;
  for (const m of map.values()) {
    if (m.kind !== "app" || !m.app) {
      continue;
    }
    const resolved = resolveHostAppStatus({
      runtime: appRuntime(m.id),
      appState: m.appState,
      argv: m.app.argv,
      isProcessAlive: isHostAppProcessAlive,
      bootAutostartDone: g().__hostAppAutostartDone === true,
    });
    if (resolved.reconcilePatch) {
      applyAppStatePatch(m, resolved.reconcilePatch);
      reconciled = true;
    }
    out.push({
      id: m.id,
      ...(m.name ? { name: m.name } : {}),
      workspaceId: m.workspaceId,
      dirPath: m.dirPath,
      permanent: m.permanent === true,
      app: {
        argv: [...m.app.argv],
        ...(m.app.cwd ? { cwd: m.app.cwd } : {}),
        ...(m.app.port !== undefined ? { port: m.app.port } : {}),
        autostart: m.app.autostart === true,
        ...(m.app.urlBinding
          ? {
              urlBinding: {
                port: m.app.urlBinding.port,
                domain: m.app.urlBinding.domain,
                ...(m.app.urlBinding.bindingId ? { bindingId: m.app.urlBinding.bindingId } : {}),
                kind: m.app.urlBinding.kind,
              },
            }
          : {}),
      },
      ...(m.appState ? { appState: { ...m.appState } } : {}),
    });
  }
  if (reconciled) {
    await persistMounts(map);
  }
  return out;
}

/**
 * Re-register a managed app's public URL binding on boot (moving it to the
 * current port while keeping any dashboard turn-off/removal). Best-effort;
 * records `notRouting` loudly if re-registration fails (#487), and `unchecked`
 * when the platform could not be read, which says nothing about the address.
 */
async function rebindAppUrlBestEffort(
  m: SiteMount,
  playerOneAdmin: ReturnType<typeof createPlayerOneAdminClientFromEnv>,
): Promise<void> {
  if (!playerOneAdmin || !m.app?.urlBinding || !m.app.port) {
    return;
  }
  try {
    const binding = await ensureStableBinding(m.app.urlBinding, m.app.port, playerOneAdmin);
    // Record the outcome either way. A binding that came back marked
    // notRouting is a real state the operator has to be able to see; if
    // this is not persisted, every surface goes on reporting a public URL
    // that resolves to the platform default page (#487).
    await setAppUrlBinding(m.id, binding);
    if (binding.notRouting) {
      g().__hostSiteApi?.logger?.error?.(
        `[hosting] public URL for ${m.id} is not routing: ${binding.notRouting.reason}`,
      );
    } else if (binding.personChange) {
      g().__hostSiteApi?.logger?.info?.(
        `[hosting] public URL for ${m.id} was ${binding.personChange.kind === "off" ? "turned off" : "removed"} in the dashboard; left as it is`,
      );
    }
  } catch (err) {
    // The platform did not say what the site is, and nothing was changed: the
    // address is unchecked, not dead.
    const reason = err instanceof Error ? err.message : String(err);
    g().__hostSiteApi?.logger?.warn?.(`[hosting] public URL for ${m.id} could not be checked: ${reason}`);
    if (m.app?.urlBinding) {
      await setAppUrlBinding(m.id, uncheckedBinding(m.app.urlBinding, err)).catch(() => undefined);
    }
  }
}

/**
 * Launch one durable managed app by id through the single supervisor.
 *
 * When `resetFailedOnBoot` is true and the app is currently neither running nor
 * awaiting respawn, a stale capped-out `"failed"` state from a prior container
 * run is cleared before spawning. An intentional operator `"stopped"` state is
 * never overridden. If the app carries a public URL binding, its boot rebind
 * runs asynchronously so external admin calls never block pre-listen readiness.
 */
export async function launchHostApp(
  id: string,
  opts?: HostAppLaunchOptions,
): Promise<{ pid?: number } | { error: string; restoreHold?: boolean }> {
  const map = await loadMounts();
  const m = map.get(id);
  if (!m || m.kind !== "app" || !m.app) {
    return { error: "host app not found" };
  }
  if (m.appState?.status === "stopped") {
    return { error: "host app is intentionally stopped" };
  }
  const deps = supervisorDeps();
  if (isRestoreHoldActive()) {
    const res = await launchApp(m, deps);
    return "error" in res ? { error: res.error, restoreHold: true } : res;
  }
  const live = appRuntime(m.id);
  if (opts?.resetFailedOnBoot && m.appState?.status === "failed" && !live.running && !live.awaitingRespawn) {
    const resetState: AppState = {
      status: "starting",
      restartsInWindow: 0,
      windowStartedAtMs: deps.now(),
    };
    m.appState = resetState;
    await persistMounts(map);
  }
  const launched = await launchApp(m, deps);
  if (!("error" in launched) && m.app.urlBinding && m.app.port) {
    void rebindAppUrlBestEffort(m, createPlayerOneAdminClientFromEnv());
  }
  return launched;
}

const OPERATOR_HOST_APP_ID_RE = /^[a-z][a-z0-9-]{1,62}$/;

function invalidEnsureSpec(spec: HostAppEnsureSpec, stateDir: string): string | undefined {
  if (!spec || typeof spec !== "object") {
    return "spec is required";
  }
  if (typeof spec.id !== "string" || !OPERATOR_HOST_APP_ID_RE.test(spec.id)) {
    return "id must match /^[a-z][a-z0-9-]{1,62}$/";
  }
  if (
    !Array.isArray(spec.argv) ||
    spec.argv.length === 0 ||
    spec.argv.some((part) => typeof part !== "string" || part.length === 0)
  ) {
    return "argv must be a non-empty array of non-empty strings";
  }
  if (!path.isAbsolute(spec.argv[0])) {
    return "argv[0] must be an absolute path";
  }
  if (typeof spec.cwd !== "string" || !path.isAbsolute(spec.cwd) || !isPathInside(stateDir, path.resolve(spec.cwd))) {
    return "cwd must be an absolute path inside the gateway's state directory";
  }
  if (spec.port !== undefined && (!Number.isInteger(spec.port) || spec.port <= 0 || spec.port > 65535)) {
    return "port must be an integer from 1 to 65535, or left out for a background service";
  }
  if (spec.env !== undefined) {
    if (!spec.env || typeof spec.env !== "object" || Array.isArray(spec.env)) {
      return "env must be an object of strings";
    }
    if (Object.values(spec.env).some((value) => typeof value !== "string")) {
      return "env must be an object of strings";
    }
  }
  if (spec.name !== undefined && typeof spec.name !== "string") {
    return "name must be a string";
  }
  if (spec.autostart !== undefined && typeof spec.autostart !== "boolean") {
    return "autostart must be a boolean";
  }
  return undefined;
}

function sameAppSpec(a: AppSpec, b: AppSpec): boolean {
  return (
    JSON.stringify([a.argv, a.cwd ?? null, a.port ?? null, a.env ?? null, a.autostart]) ===
    JSON.stringify([b.argv, b.cwd ?? null, b.port ?? null, b.env ?? null, b.autostart])
  );
}

/**
 * Why host-site declined an operator extension's registry change. Internal: the gateway's bridge
 * (`gateway/host-apps-operator.ts`) turns it into the seam's `{ ok: false, code, message }`. These never reach an
 * agent tool's result, so the envelope is built there, outside this agent-tool module and its refusal census.
 */
export type OperatorHostAppDeclined<Code extends string> = { declined: Code; message: string };

/**
 * Register (or update in place) a permanent app an operator extension owns (T-992c9b4b8aec). Registers only: the boot
 * autostart, or `launchHostApp`, starts it. The caller's operator check is the bridge's (`host-apps-operator.ts`).
 */
export async function ensureOperatorHostApp(
  ownerPluginId: string,
  spec: HostAppEnsureSpec,
): Promise<
  | { id: string; created: boolean; changed: boolean }
  | OperatorHostAppDeclined<"unavailable" | "invalid_params" | "id_taken">
> {
  const stateDir = g().__hostSiteStateDir;
  if (!stateDir) {
    return { declined: "unavailable", message: "host-site is not initialised yet" };
  }
  const invalid = invalidEnsureSpec(spec, stateDir);
  if (invalid) {
    return { declined: "invalid_params", message: invalid };
  }
  const name = spec.name?.trim() || undefined;
  const wanted: AppSpec = {
    argv: [...spec.argv],
    cwd: path.resolve(spec.cwd),
    ...(spec.port !== undefined ? { port: spec.port } : {}),
    ...(spec.env && Object.keys(spec.env).length > 0 ? { env: { ...spec.env } } : {}),
    autostart: spec.autostart ?? true,
    respawn: { ...DEFAULT_RESPAWN_POLICY },
  };
  const map = await loadMounts();
  const existing = map.get(spec.id);
  if (existing) {
    if (existing.operatorOwner !== ownerPluginId || existing.kind !== "app" || !existing.app) {
      return {
        declined: "id_taken",
        message: `A hosted app or site with id ${spec.id} exists that this extension did not make.`,
      };
    }
    if (sameAppSpec(existing.app, wanted) && existing.name === name) {
      return { id: spec.id, created: false, changed: false };
    }
    // Keep what the runtime manages on the row (url binding, respawn counters); replace only the declared spec.
    existing.app = {
      ...wanted,
      respawn: existing.app.respawn ?? wanted.respawn,
      ...(existing.app.urlBinding ? { urlBinding: existing.app.urlBinding } : {}),
    };
    existing.name = name;
    await persistMounts(map);
    return { id: spec.id, created: false, changed: true };
  }
  map.set(spec.id, {
    id: spec.id,
    workspaceId: "",
    dirPath: "",
    ...(name ? { name } : {}),
    createdAt: Date.now(),
    kind: "app",
    permanent: true,
    operatorOwner: ownerPluginId,
    // No appState: `stopped` would keep the boot autostart from launching it (`shouldAutostart`).
    app: wanted,
  });
  await persistMounts(map);
  return { id: spec.id, created: true, changed: false };
}

/** Stop, then remove, an app this operator extension made (T-992c9b4b8aec). No such row: `removed: false`. */
export async function removeOperatorHostApp(
  ownerPluginId: string,
  id: string,
): Promise<
  { removed: boolean } | OperatorHostAppDeclined<"unavailable" | "invalid_params" | "not_owner" | "stop_failed">
> {
  if (!g().__hostSiteStateDir) {
    return { declined: "unavailable", message: "host-site is not initialised yet" };
  }
  if (typeof id !== "string" || !OPERATOR_HOST_APP_ID_RE.test(id)) {
    return { declined: "invalid_params", message: "id must match /^[a-z][a-z0-9-]{1,62}$/" };
  }
  const map = await loadMounts();
  const existing = map.get(id);
  if (!existing) {
    return { removed: false };
  }
  if (existing.operatorOwner !== ownerPluginId) {
    return { declined: "not_owner", message: `The hosted app ${id} was not made by this extension.` };
  }
  if (existing.kind === "app") {
    const stopped = await stopApp(id, supervisorDeps());
    if (stopped && "error" in stopped && stopped.error) {
      return {
        declined: "stop_failed",
        message: `Could not stop ${id} (${stopped.error}); its row is kept so the live process is not orphaned.`,
      };
    }
  }
  const fresh = await loadMounts();
  const had = fresh.delete(id);
  if (had) {
    await persistMounts(fresh);
  }
  return { removed: had };
}

/** Live in-memory runtime state for a managed app (sub-millisecond, no I/O). */
export function getHostAppRuntime(id: string): HostAppRuntimeInfo {
  return appRuntime(id);
}

function discoverLoopbackRouterPorts(): Set<number> {
  const ports = new Set<number>();
  try {
    for (const provider of listDiscoverableProviderSnapshots()) {
      const port = parseLoopbackRouterPort(provider);
      if (port !== null) {
        ports.add(port);
      }
    }
  } catch {
    // Best-effort: unit tests or minimal setups without a providers store fall
    // back to CLIProxyAPI binary detection.
  }
  return ports;
}

/**
 * Boot autostart: relaunch every permanent managed app that should come back
 * (see shouldAutostart). Idempotent -- launchApp no-ops an already-running app,
 * so a second call (e.g. an in-process SIGUSR1 restart) won't double-spawn.
 * Best-effort per app: one bad app never blocks the others. Called from
 * `server.impl.ts` after operator pre-listen tasks (or by an operator extension
 * passing `skipIds` for mounts it already launched first).
 */
export async function reconcileHostApps(opts?: HostAppReconcileOptions): Promise<{ launched: number; total: number }> {
  return reconcileHostAppsInternal(opts, g().__hostSiteApi?.logger, false);
}

async function reconcileHostAppsInternal(
  opts?: HostAppReconcileOptions,
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void },
  resetFailedRouter = false,
): Promise<{ launched: number; total: number }> {
  const map = await loadMounts();
  const deps = supervisorDeps();
  const skip = opts?.skipIds ? new Set(opts.skipIds) : null;
  const loopbackRouterPorts = resetFailedRouter ? discoverLoopbackRouterPorts() : undefined;
  const autostartOpts = { resetFailedRouter, loopbackRouterPorts };
  const candidates: SiteMount[] = [];
  for (const m of map.values()) {
    if (m.kind !== "app" || m.permanent !== true || m.app?.autostart !== true || skip?.has(m.id)) {
      continue;
    }
    if (shouldAutostart(m, autostartOpts)) {
      candidates.push(m);
    } else {
      const status = m.appState?.status ?? "unknown";
      const reason = m.appState?.lastError ? `; lastError=${m.appState.lastError}` : "";
      logger?.warn?.(`[host_site] autostart: skipped ${m.name ?? m.id} (${m.id}) because status=${status}${reason}`);
    }
  }
  // A full restore arrives paused: no app autostarts until Go live, which
  // calls this again (backup/restore-golive.ts).
  if (isRestoreHoldActive()) {
    return { launched: 0, total: candidates.length };
  }
  let launched = 0;
  const playerOneAdmin = createPlayerOneAdminClientFromEnv();
  for (const m of candidates) {
    try {
      // Re-check current status right before launching so an operator `stop`
      // issued while the boot loop is walking the candidate list is honored.
      if (m.appState?.status === "stopped") {
        continue;
      }
      const live = appRuntime(m.id);
      if (resetFailedRouter && m.appState?.status === "failed" && !live.running && !live.awaitingRespawn) {
        logger?.info?.(`[host_site] autostart: resetting failed router ${m.name ?? m.id} (${m.id}) on fresh boot`);
        m.appState = {
          status: "starting",
          restartsInWindow: 0,
          windowStartedAtMs: deps.now(),
        };
        await persistMounts(map);
      }
      const r = await launchApp(m, deps);
      if (!("error" in r)) {
        launched++;
      }
      // Find the app's binding by id and move it to the current port on boot,
      // keeping what a person changed in the dashboard. Best-effort.
      await rebindAppUrlBestEffort(m, playerOneAdmin);
    } catch (err) {
      logger?.warn?.(`[hosting] autostart failed for ${m.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  g().__hostAppAutostartDone = true;
  return { launched, total: candidates.length };
}

/**
 * Run default boot autostart at most once per gateway process boot (guarded by
 * both `Symbol.for` across module graphs and the legacy `__hostAppReconcilerStarted`
 * flag for in-process SIGUSR1 reloads and boot tests). Returns `true` if this
 * call started the boot autostart pass, `false` if already started.
 */
export function startHostAppsAutostartOnce(logger?: {
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
}): boolean {
  const gs = g();
  const symGlobal = globalThis as Record<PropertyKey, unknown>;
  if (symGlobal[HOST_APP_BOOT_RECONCILER_KEY] || gs.__hostAppReconcilerStarted) {
    return false;
  }
  symGlobal[HOST_APP_BOOT_RECONCILER_KEY] = true;
  gs.__hostAppReconcilerStarted = true;
  const activeLogger = logger ?? g().__hostSiteApi?.logger;
  void reconcileHostAppsInternal(undefined, activeLogger, true)
    .then((r) => {
      if (r.total > 0) {
        activeLogger?.info?.(`[host_site] autostart: launched ${r.launched}/${r.total} permanent app(s)`);
      }
    })
    .catch((err) => {
      activeLogger?.warn?.(`[host_site] boot autostart failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  return true;
}

// ── Tool ─────────────────────────────────────────────────────────────────

const HostSiteInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["mount", "host-app", "promote", "list", "stop", "restart", "logs", "unmount", "ack-migration"],
      description:
        "mount: publish a static workspace dir at a GUID URL (temporary unless promoted). " +
        "host-app: register a PERMANENT managed process that autostarts on boot and respawns on crash -- a server (argv + port) " +
        "or, with port omitted, a background service/daemon with no HTTP surface (e.g. a sync agent or userspace VPN). " +
        "promote: make an existing static mount permanent (drop its TTL). " +
        "list: the maintained list of hosted sites (status + migration alert). " +
        "stop / restart / logs: control a managed app. unmount: revoke a mount (kills the app if it's one). " +
        "ack-migration: dismiss the one-time legacy-sites migration alert after the operator has been guided.",
    },
    workspaceId: {
      type: "string",
      description: "Workspace ID (UUID or slug). Required for 'mount'.",
    },
    dirPath: {
      type: "string",
      description: "Path inside the workspace to host. Empty/omitted = workspace root. Must stay inside the workspace.",
    },
    name: {
      type: "string",
      description: "Optional human-readable label shown in 'list'.",
    },
    ttlMinutes: {
      type: "number",
      description:
        "Optional time-to-live in minutes. Omit (default) for an indefinite mount that survives gateway restart.",
    },
    interactive: {
      type: "boolean",
      description: `When true (default), the mount exposes the interactive-page wiring: a /${HOST_SITE_SHIM_FILE} shim and a /__post__ endpoint that lets the page send messages back into your chat session. Set false for a pure static site that should not be able to post.`,
    },
    id: {
      type: "string",
      description: "Mount/app ID returned by 'mount'/'host-app'. Required for unmount/promote/stop/restart/logs.",
    },
    argv: {
      type: "array",
      items: { type: "string" },
      description: 'host-app: the server command as an argv array, e.g. ["npx","-y","serve","-l","5173","-s","."].',
    },
    command: {
      type: "string",
      description:
        "host-app: convenience alternative to argv -- a command string split on whitespace (no shell quoting).",
    },
    port: {
      type: "number",
      description:
        "host-app: the local port the server binds. Required for anything that should be reachable over HTTP; " +
        "OMIT for a background service (daemon) with no port -- it is still supervised and autostarted.",
    },
    env: {
      type: "object",
      description: "host-app: extra non-secret environment variables merged over the clean runtime allowlist.",
      additionalProperties: { type: "string" },
    },
    public: {
      type: "boolean",
      description:
        "host-app: when true, ask Player One Admin for a stable public URL that survives restarts. Omit for gateway-host-only access. " +
        "Requires port (a portless background service cannot have a URL).",
    },
    lines: {
      type: "number",
      description: "logs: how many recent output lines to return (default 100).",
    },
  },
} as const;

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(code: string, message: string) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: code, message }) }],
  };
}

/**
 * A row an operator extension owns (`ensureOperatorHostApp`, T-992c9b4b8aec) is that extension's alone: the `hosting`
 * tool lists none and refuses every action on one, whatever the caller's workspace access (review P3-1, #1052).
 */
function operatorOwnedRefusal(mount: SiteMount | undefined) {
  return mount?.operatorOwner
    ? fail(
        "operator_owned",
        `This app is managed by the operator extension ${mount.operatorOwner}; it can't be read or changed from here.`,
      )
    : undefined;
}

/**
 * A hosted address has no gate but the unguessable id inside it: whoever holds
 * the link can fetch the page. Every result that hands an address back carries
 * this once, so the agent tells the operator what the link is before they pass
 * it on (operator ruling, 2026-09-02). Results with no address omit it.
 */
export const HOSTED_LINK_PRIVACY_NOTICE =
  "When you give a hosted link to the operator, tell them that anyone who has it can open the page: " +
  "the identifier in the address is its only protection, so it should be shared only with people who " +
  "are meant to see it.";

/**
 * What the agent is told when the install has no content address, so a page
 * it builds runs sandboxed (`gateway/content-origin.ts`).
 */
export const HOSTED_SANDBOX_NOTE =
  "This install serves hosted pages sandboxed, because it has no separate content address: scripts, forms, " +
  "pop-ups, fetches of the site's own files and PlayerOne posts work, but the page has no localStorage, " +
  "sessionStorage, IndexedDB or cookies, and touching them throws. Keep state with the agent (PlayerOne.post) " +
  "or in the workspace. The operator gets them back by giving the install a content address (PLAYER_ONE_CONTENT_URL, " +
  "beside its PLAYER_ONE_PUBLIC_URL).";

/** The full address a hosted mount is served from when a content or public origin is configured, else its path. */
function hostedMountUrl(id: string, contentOrigin: string | undefined = resolveContentOrigin()): string {
  const mountPath = `/__files__/${id}/`;
  const origin = contentOrigin ?? resolvePublicOrigin();
  return origin ? contentOriginLocation(origin, mountPath) : mountPath;
}

export function createHostSiteTool(ctx: WorkspaceCallerContext = {}) {
  const ownerSessionKey = ctx?.sessionKey;
  const ownerAgentId = ctx?.agentId;
  return {
    name: "hosting",
    label: "Hosting",
    description:
      "Publish a workspace directory at a GUID-routed URL: /__files__/<guid>/. " +
      "Use for a site a panels file tab cannot show: scripts that fetch or import files at run time, pages that link " +
      "to each other, storage, forms or pop-ups, or a link to share. An HTML file with its own CSS, JS and images opens " +
      "in a file tab without hosting. The browser " +
      'loads index.html by default; relative refs like <link href="style.css"> and <img src="logo.png"> ' +
      "resolve under the mount. JS runs in a real browser context (no preview-sandbox limitations). " +
      "Mounts are persistent across gateway restart by default; pass ttlMinutes to auto-expire. " +
      "Files are read live from the workspace on each request, so edits show up on browser reload. " +
      "By default the mount exposes an interactive-page wiring: the page can " +
      `<script src="${HOST_SITE_SHIM_FILE}"></script> and call ${HOST_SITE_SHIM_GLOBAL}.message(text, data) / ` +
      `${HOST_SITE_SHIM_GLOBAL}.reply(text, data) to send something back into your chat session. ` +
      "See the interactive-page skill for the full pattern. Pass interactive:false for a pure static site. " +
      "The GUID is the access token -- anyone with the URL can fetch. Hand it only to the operator. " +
      "Before hosting, ask the operator: permanent, or just testing for now? Showing a file in a tab is not hosting. " +
      "Testing = mount (static) or a dev server (temporary, dies on restart). Permanent = host-app for a server " +
      "(autostarts on boot, respawns on crash, stable URL) or mount+promote for a static site. " +
      "host-app with NO port registers a permanent background service (daemon, no HTTP) -- same supervision, no URL; " +
      "see the background-services skill. " +
      "hosting list is the maintained list of everything hosted (and surfaces a one-time migration alert for pre-existing sites).",
    parameters: HostSiteInput,
    async execute(_callId: string, params: Record<string, unknown>) {
      const action = params.action as string;
      try {
        switch (action) {
          case "mount": {
            const workspaceId = (params.workspaceId as string | undefined)?.trim();
            if (!workspaceId) {
              return fail("missing_params", "workspaceId is required for mount");
            }

            const rawDir = (params.dirPath as string | undefined)?.trim() ?? "";
            let workspaceAccess;
            try {
              workspaceAccess = await requireWorkspaceBasePathAccess(workspaceId, rawDir || undefined, ctx, "manage");
            } catch (error) {
              return fail("workspace_access_denied", (error as Error).message);
            }
            const ws = workspaceAccess.workspace;
            const dirPath = workspaceAccess.basePath ?? "";

            const absDir = path.resolve(ws.localPath, dirPath);
            const root = path.resolve(ws.localPath);
            if (!(absDir === root || absDir.startsWith(root + path.sep))) {
              return fail("bad_dir_path", "dirPath escapes the workspace");
            }
            try {
              const stat = await fs.stat(absDir);
              if (!stat.isDirectory()) {
                return fail("not_a_directory", `Not a directory: ${dirPath || "(root)"}`);
              }
            } catch {
              return fail("dir_not_found", `Directory does not exist: ${dirPath || "(root)"}`);
            }
            const mountRoot = await resolveMountRoot(ws.localPath, dirPath);
            if (!mountRoot) {
              return fail("bad_dir_path", "dirPath leads outside the workspace through a link");
            }
            if (await crossedContentInWorkspace(ws.localPath, mountRoot)) {
              return fail(
                "protected_path",
                "Files another Arc sent (a share's incoming folder, the transfer inbox) are never hosted.",
              );
            }
            if (namesSecretBearingFile(dirPath) || (await secretBearingInWorkspace(ws.localPath, mountRoot))) {
              return fail("protected_path", "Secret-bearing directories (.git, .ssh, .env*, .npmrc) are never hosted.");
            }
            const protectedReason = await protectedFromServing(mountRoot);
            if (protectedReason) {
              return fail("protected_path", `${protectedReason} hosting publishes workspace files only.`);
            }

            const id = crypto.randomBytes(16).toString("hex");
            const now = Date.now();
            const ttlMin = params.ttlMinutes as number | undefined;

            // Interactive wiring is on by default. Skip it only when explicitly
            // false, or when the registration context didn't surface a
            // sessionKey (so we have nothing to inject INTO). Tools created
            // outside an active session — none today, but defensive — get a
            // static-only mount, never a dangling post token.
            const interactiveRequested = params.interactive !== false;
            const interactive = interactiveRequested && !!ownerSessionKey;

            const mount: SiteMount = {
              id,
              workspaceId: ws.id,
              dirPath,
              kind: "static",
              name: (params.name as string | undefined)?.trim() || undefined,
              createdAt: now,
              expiresAt: typeof ttlMin === "number" && ttlMin > 0 ? now + ttlMin * 60_000 : undefined,
              postToken: interactive ? crypto.randomBytes(16).toString("hex") : undefined,
              ownerSessionKey: interactive ? ownerSessionKey : undefined,
              ownerAgentId: interactive ? ownerAgentId : undefined,
            };

            const map = await loadMounts();
            map.set(id, mount);
            await persistMounts(map);

            // No content address: the page runs sandboxed, with no storage
            // of its own (gateway/content-origin.ts). The agent hears it here.
            const contentOrigin = resolveContentOrigin();
            const sandboxed = contentOrigin === undefined;
            return ok({
              id,
              url: hostedMountUrl(id, contentOrigin),
              notice: HOSTED_LINK_PRIVACY_NOTICE,
              ...(sandboxed ? { sandboxed: true, sandboxNote: HOSTED_SANDBOX_NOTE } : {}),
              workspaceId: ws.id,
              dirPath,
              name: mount.name ?? null,
              interactive,
              expiresAt: mount.expiresAt ? new Date(mount.expiresAt).toISOString() : null,
              hint:
                'Show it to the operator in a tab: panels({ action: "open", kind: "url", title: "<short name of the site>", url: "/__files__/' +
                id +
                '/", workspaceId: "' +
                ws.id +
                '" }). Passing workspaceId makes the tab reload when you edit the page, or a stylesheet, script or picture it links, so the operator sees ' +
                "your edits without refreshing. The tab survives a page reload; no reopen link is needed. Index.html loads by " +
                "default; sibling assets resolve relative to the mount; the trailing slash matters." +
                (interactive
                  ? ` Interactive wiring is ON: include <script src="${HOST_SITE_SHIM_FILE}"></script> in your HTML, then call ${HOST_SITE_SHIM_GLOBAL}.message(text, data) or ${HOST_SITE_SHIM_GLOBAL}.reply(text, data) from page JS to send something back into this chat. See the interactive-page skill.`
                  : interactiveRequested
                    ? " Interactive wiring DISABLED -- no sessionKey was captured at tool registration."
                    : " Interactive wiring disabled (interactive:false)."),
            });
          }

          case "list": {
            const map = await loadMountsFreshForManagement();
            const liveBindings = await liveBindingsFor(map.values());
            const contentOrigin = resolveContentOrigin();
            const now = Date.now();
            const items: unknown[] = [];
            let dirty = false;
            for (const [id, mount] of map) {
              if (mount.operatorOwner) {
                continue;
              }
              // Permanent entries are exempt from TTL pruning.
              if (mount.expiresAt && mount.expiresAt < now && !mount.permanent) {
                map.delete(id);
                dirty = true;
                continue;
              }
              try {
                await requireWorkspaceBasePathAccess(mount.workspaceId, mount.dirPath || undefined, ctx, "use");
              } catch {
                continue;
              }
              const isApp = mount.kind === "app";
              const resolved = isApp
                ? resolveHostAppStatus({
                    runtime: appRuntime(id),
                    appState: mount.appState,
                    argv: mount.app?.argv,
                    isProcessAlive: isHostAppProcessAlive,
                    bootAutostartDone: g().__hostAppAutostartDone === true,
                  })
                : undefined;
              if (resolved?.reconcilePatch) {
                applyAppStatePatch(mount, resolved.reconcilePatch);
                dirty = true;
              }
              items.push({
                id: mount.id,
                url: hostedMountUrl(mount.id, contentOrigin),
                kind: mount.kind ?? "static",
                permanent: mount.permanent ?? false,
                workspaceId: mount.workspaceId,
                dirPath: mount.dirPath,
                name: mount.name ?? null,
                createdAt: new Date(mount.createdAt).toISOString(),
                expiresAt: mount.expiresAt ? new Date(mount.expiresAt).toISOString() : null,
                ...(isApp && resolved
                  ? {
                      port: mount.app?.port ?? null,
                      status: resolved.status,
                      pid: resolved.pid,
                      ...(resolved.awaitingRespawn ? { awaitingRespawn: true } : {}),
                      // Say when the URL resolves but routes nowhere, or a person
                      // turned it off or removed it. The four-surface diagnosis
                      // depends on surfaces disagreeing out loud; a bare publicUrl
                      // hid the one surface that was actually broken (#487).
                      ...describePublicUrl(mount.app?.urlBinding, liveBindings, mount.app?.port),
                    }
                  : {}),
              });
            }
            if (dirty) {
              await persistMounts(map);
            }
            const migration = await hostSiteMigrationStatus();
            return ok({
              mounts: items,
              // Only when the list actually hands an address back.
              ...(items.length > 0 ? { notice: HOSTED_LINK_PRIVACY_NOTICE } : {}),
              ...(migration.needed
                ? {
                    migration: {
                      needed: true,
                      legacyCount: migration.legacyCount,
                      guidance:
                        `${migration.legacyCount} hosted site(s) were created before permanent hosting and will NOT ` +
                        `come back after a gateway restart. Ask the operator which to make permanent: a static site -> ` +
                        `hosting promote {id}; a server/app -> re-launch it with hosting host-app. When done (or if ` +
                        `they want none kept), call hosting ack-migration to dismiss this. See the website-builder skill.`,
                    },
                  }
                : {}),
            });
          }

          case "host-app": {
            const workspaceId = (params.workspaceId as string | undefined)?.trim();
            if (!workspaceId) {
              return fail("missing_params", "workspaceId is required for host-app");
            }

            const rawDir = (params.dirPath as string | undefined)?.trim() ?? "";
            let workspaceAccess;
            try {
              workspaceAccess = await requireWorkspaceBasePathAccess(workspaceId, rawDir || undefined, ctx, "manage");
            } catch (error) {
              return fail("workspace_access_denied", (error as Error).message);
            }
            const ws = workspaceAccess.workspace;
            const dirPath = workspaceAccess.basePath ?? "";

            let argv: string[] = Array.isArray(params.argv)
              ? (params.argv as unknown[]).filter((x): x is string => typeof x === "string")
              : [];
            if (argv.length === 0 && typeof params.command === "string" && params.command.trim()) {
              argv = params.command.trim().split(/\s+/);
            }
            if (argv.length === 0) {
              return fail("missing_params", "argv (array) or command (string) is required for host-app");
            }

            // Port is optional: absent means a background service (daemon) with
            // no HTTP surface -- supervised and autostarted, but never bindable
            // to a public URL.
            const port = typeof params.port === "number" ? params.port : undefined;
            if (port !== undefined && port <= 0) {
              return fail(
                "missing_params",
                "port must be a positive number (omit it entirely for a background service)",
              );
            }
            if (params.public && !port) {
              return fail(
                "missing_params",
                "public:true requires a port -- a portless background service has no HTTP surface to bind a URL to",
              );
            }

            const env =
              params.env && typeof params.env === "object" && !Array.isArray(params.env)
                ? (params.env as Record<string, string>)
                : undefined;

            const id = crypto.randomBytes(16).toString("hex");
            const now = Date.now();
            const mount: SiteMount = {
              id,
              workspaceId: ws.id,
              dirPath,
              kind: "app",
              permanent: true,
              name: (params.name as string | undefined)?.trim() || undefined,
              createdAt: now,
              ownerSessionKey,
              ownerAgentId,
              app: { argv, port, env, autostart: true, respawn: { ...DEFAULT_RESPAWN_POLICY } },
              appState: { status: "starting" },
            };

            const map = await loadMounts();
            map.set(id, mount);
            await persistMounts(map);

            const launch = await launchApp(mount, supervisorDeps());

            // Bind a stable public URL through Player One Admin when requested. Best-effort:
            // a binding failure never fails the host-app call (the app still runs on
            // the runtime host port); the operator just doesn't get a public URL.
            let publicUrl: string | null = null;
            let bindingNote: string | undefined;
            if (params.public && port) {
              const playerOneAdmin = createPlayerOneAdminClientFromEnv();
              if (!playerOneAdmin) {
                bindingNote =
                  "public URL skipped: Player One Admin API is not configured (set PLAYER_ONE_ADMIN_API_URL and PLAYER_ONE_ADMIN_INSTANCE_TOKEN). The app runs on the gateway host port.";
              } else {
                try {
                  const binding = await ensureStableBinding(undefined, port, playerOneAdmin);
                  mount.app!.urlBinding = binding;
                  await persistMounts(map);
                  publicUrl = `https://${binding.domain}/`;
                } catch (err) {
                  bindingNote = `public URL binding failed: ${err instanceof Error ? err.message : String(err)}`;
                  g().__hostSiteApi?.logger?.warn?.(`[hosting] ${bindingNote}`);
                }
              }
            }

            return ok({
              id,
              kind: "app",
              port: port ?? null,
              permanent: true,
              launched: !("error" in launch),
              ...("error" in launch ? { error: launch.error } : { pid: launch.pid }),
              publicUrl,
              // A portless service, or a bind that did not happen, hands back no
              // address, so it gets no notice.
              ...(publicUrl ? { notice: HOSTED_LINK_PRIVACY_NOTICE } : {}),
              ...(bindingNote ? { bindingNote } : {}),
              hint: port
                ? "Permanent managed app registered: it autostarts on gateway boot and respawns on crash (capped). " +
                  "Use hosting list for status, hosting logs to tail output, hosting stop/restart to control it. " +
                  "Tell the operator this site is PERMANENT and survives restarts" +
                  (publicUrl ? " at the stable URL above." : ".")
                : "Permanent background service registered: it autostarts on gateway boot and respawns on crash (capped). " +
                  "It has no port and no URL -- use hosting list for status, hosting logs to tail output, " +
                  "hosting stop/restart to control it. Tell the operator this service is PERMANENT and survives restarts.",
            });
          }

          case "promote": {
            const id = (params.id as string | undefined)?.trim();
            if (!id) {
              return fail("missing_params", "id is required for promote");
            }
            const map = await loadMounts();
            const m = map.get(id);
            const operatorOwned = operatorOwnedRefusal(m);
            if (operatorOwned) {
              return operatorOwned;
            }
            if (!m) {
              return fail("not_found", `No mount with id: ${id}`);
            }
            try {
              await requireWorkspaceBasePathAccess(m.workspaceId, m.dirPath || undefined, ctx, "manage");
            } catch (error) {
              return fail("workspace_access_denied", (error as Error).message);
            }
            m.permanent = true;
            if (m.kind === undefined) {
              m.kind = "static";
            }
            delete m.expiresAt;
            await persistMounts(map);
            return ok({
              id,
              permanent: true,
              kind: m.kind,
              notice: HOSTED_LINK_PRIVACY_NOTICE,
              note:
                m.kind === "app"
                  ? "app is already supervised"
                  : "static mount is now permanent (no TTL); it already survives gateway restart",
            });
          }

          case "stop": {
            const id = (params.id as string | undefined)?.trim();
            if (!id) {
              return fail("missing_params", "id is required for stop");
            }
            const map = await loadMounts();
            const m = map.get(id);
            const operatorOwned = operatorOwnedRefusal(m);
            if (operatorOwned) {
              return operatorOwned;
            }
            if (!m) {
              return fail("not_found", `No mount with id: ${id}`);
            }
            try {
              await requireWorkspaceBasePathAccess(m.workspaceId, m.dirPath || undefined, ctx, "manage");
            } catch (error) {
              return fail("workspace_access_denied", (error as Error).message);
            }
            const stopRes = await stopApp(id, supervisorDeps());
            if (stopRes && "error" in stopRes && stopRes.error) {
              return fail("stop_failed", stopRes.error);
            }
            return ok({ id, stopped: true });
          }

          case "restart": {
            const id = (params.id as string | undefined)?.trim();
            if (!id) {
              return fail("missing_params", "id is required for restart");
            }
            const map = await loadMounts();
            const m = map.get(id);
            const operatorOwned = operatorOwnedRefusal(m);
            if (operatorOwned) {
              return operatorOwned;
            }
            if (!m || m.kind !== "app") {
              return fail("not_app", `Mount ${id} is not a managed app`);
            }
            try {
              await requireWorkspaceBasePathAccess(m.workspaceId, m.dirPath || undefined, ctx, "manage");
            } catch (error) {
              return fail("workspace_access_denied", (error as Error).message);
            }
            const res = await restartApp(m, supervisorDeps());
            return ok({
              id,
              restarted: !("error" in res),
              ...("error" in res ? { error: res.error } : { pid: res.pid }),
            });
          }

          case "logs": {
            const id = (params.id as string | undefined)?.trim();
            if (!id) {
              return fail("missing_params", "id is required for logs");
            }
            const map = await loadMounts();
            const m = map.get(id);
            const operatorOwned = operatorOwnedRefusal(m);
            if (operatorOwned) {
              return operatorOwned;
            }
            if (!m) {
              return fail("not_found", `No mount with id: ${id}`);
            }
            try {
              await requireWorkspaceBasePathAccess(m.workspaceId, m.dirPath || undefined, ctx, "use");
            } catch (error) {
              return fail("workspace_access_denied", (error as Error).message);
            }
            const lines = typeof params.lines === "number" ? params.lines : 100;
            return ok({ id, logs: appLogs(id, lines) });
          }

          case "ack-migration": {
            const res = await ackHostSiteMigration();
            return ok({ acknowledged: true, stamped: res.stamped });
          }

          case "unmount": {
            const id = (params.id as string | undefined)?.trim();
            if (!id) {
              return fail("missing_params", "id is required for unmount");
            }
            const map = await loadMounts();
            const existing = map.get(id);
            const operatorOwned = operatorOwnedRefusal(existing);
            if (operatorOwned) {
              return operatorOwned;
            }
            if (existing) {
              try {
                await requireWorkspaceBasePathAccess(
                  existing.workspaceId,
                  existing.dirPath || undefined,
                  ctx,
                  "manage",
                );
              } catch (error) {
                return fail("workspace_access_denied", (error as Error).message);
              }
            }
            // Kill the managed process and drop its Player One Admin URL binding before
            // removing the entry (both best-effort).
            const releaseErrors: string[] = [];
            // Every address the stop removed, a person's own domain included (ADR-056 rule 12).
            const publicAddressesRemoved: string[] = [];
            if (existing?.kind === "app") {
              const stopRes = await stopApp(id, supervisorDeps());
              if (stopRes && "error" in stopRes && stopRes.error) {
                return fail(
                  "stop_failed",
                  `Could not stop managed app ${id} before unmount (${stopRes.error}); kept the registry entry and any public URL binding so the live process is not orphaned.`,
                );
              }
              if (existing.app?.urlBinding) {
                const playerOneAdmin = createPlayerOneAdminClientFromEnv();
                if (playerOneAdmin) {
                  // Stops the site (the plan's quota unit) and drops a custom
                  // binding. Surfaced rather than swallowed: an unreported
                  // failure here leaks the tenant's site quota (#188).
                  const released = await releasePublicAllocation(existing.app.urlBinding, playerOneAdmin);
                  releaseErrors.push(...released.errors);
                  publicAddressesRemoved.push(...released.released);
                } else {
                  releaseErrors.push(
                    "Player One Admin is not configured here, so the public allocation was not released.",
                  );
                }
              }
            }
            const had = map.delete(id);
            if (had) {
              await persistMounts(map);
            }
            return ok({
              removed: had,
              ...(publicAddressesRemoved.length > 0 ? { publicAddressesRemoved } : {}),
              ...(releaseErrors.length > 0 ? { publicAllocationWarnings: releaseErrors } : {}),
            });
          }

          default:
            return fail("unknown_action", `Unknown action: ${action}`);
        }
      } catch (err) {
        return fail("error", err instanceof Error ? err.message : String(err));
      }
    },
  };
}
