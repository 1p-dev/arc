import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { request as requestHttp, type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { generateNoVncPassword, NOVNC_PASSWORD_ENV_KEY } from "../agents/sandbox/novnc-auth.js";
import { loadConfig } from "../config/config.js";
import { readConfiguredPublicUrl } from "../gateway/public-url.js";
import { createManagedTempDirSync } from "../infra/managed-temp.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import { killProcessTree } from "../process/kill-tree.js";
import { browserStopKey, trackBrowserStop } from "./browser-stops.js";
import { withCdpSocket, type CdpSendFn } from "./cdp.helpers.js";
import { readBrowserProcessStartTimeTicks } from "./chrome-mcp-orphans.js";
import { resolveBrowserExecutableForPlatform } from "./chrome.executables.js";
import {
  getChromeWebSocketUrl,
  isChromeReachable,
  launchPlayerOneChrome,
  resolvePlayerOneUserDataDir,
  stopPlayerOneChrome,
} from "./chrome.js";
import { purgeStaleChromiumProcessSingleton } from "./chrome.process-singleton.js";
import { browserNavigate } from "./client-actions-core.js";
import { browserCloseTab, browserOpenTab, browserStart, browserStop, browserTabs } from "./client.js";
import {
  resolveBrowserConfig,
  resolveProfile,
  type ResolvedBrowserConfig,
  type ResolvedBrowserProfile,
} from "./config.js";
import {
  injectNoVncClipboardBridge,
  NOVNC_CLIPBOARD_BRIDGE_SUFFIX,
  renderNoVncClipboardBridge,
} from "./novnc-clipboard-bridge.js";
import { visualBrowserOpenboxArgs, writeVisualBrowserOpenboxConfig } from "./visual-browser-openbox.js";
import { startVisualBrowserPageWatcher, type VisualBrowserPageWatcher } from "./visual-browser-page-watcher.js";
import {
  getVisualBrowserBackend,
  registerVisualBrowserBackend,
  stopAllVisualBrowserBackends,
  stopVisualBrowserBackend,
  type VisualBrowserBackend,
  type VisualBrowserProcessOwner,
} from "./visual-browser-registry.js";

const log = createSubsystemLogger("browser").child("browser-login");

const LOGIN_PATH_PREFIX = "/v1/browser-login";
const DEFAULT_LOGIN_TTL_MS = 30 * 60_000;
const LOGIN_SCREEN_WIDTH = 1440;
const LOGIN_SCREEN_HEIGHT = 900;
const DOCKER_BROWSER_RUNTIME_DIR = "/opt/player-one-browser-runtime";
const DOCKER_BROWSER_USER_DATA_DIR = "/home/sandbox/.chrome";
const DOCKER_BROWSER_CLOSE_TIMEOUT_MS = 5_000;
const BROWSER_DOWNLOADS_DIRECTORY = "Player One Downloads";
const VISUAL_BROWSER_NO_STARTUP_WINDOW_ARG = "--no-startup-window";
const VISUAL_BROWSER_LEGACY_KEEP_ALIVE_ARG = "--keep-alive-for-test";
const RESERVED_DISPLAY_NUMBERS = new Set<number>();

type BrowserLoginBackend = VisualBrowserBackend;

type BrowserLoginSession = BrowserLoginBackend & {
  token: string;
  profile: string;
  viewOnly: boolean;
  agentSessionKey?: string;
  controlRequestedAt?: number;
  controlRequestSequence: number;
  handBackSequence: number;
  startedAt: number;
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
};

export type BrowserLoginInfo = {
  active: boolean;
  viewOnly: boolean;
  canRequestControl: boolean;
  controlRequested: boolean;
  profile: string;
  mode: "local" | "docker";
  downloadDir: string;
  downloads: Array<BrowserLoginDownload & { sourcePath: string }>;
  startedAt: string;
  expiresAt: string;
  path: string;
  url: string;
};

type BrowserLoginDownload = {
  name: string;
  size: number;
  modifiedAt: string;
  url: string;
};

const sessionsByToken = new Map<string, BrowserLoginSession>();
const tokenByProfile = new Map<string, string>();
const observerTokenByProfile = new Map<string, string>();
const backendStartingByProfile = new Map<string, Promise<BrowserLoginBackend>>();
const pageEnsuringByProfile = new Map<string, Promise<void>>();
const pageWatcherByBackend = new WeakMap<BrowserLoginBackend, VisualBrowserPageWatcher>();
const pageWatcherStartingByBackend = new WeakMap<BrowserLoginBackend, Promise<void>>();
const pageWatcherStarts = new Set<Promise<void>>();

export function humanLoginSessionRecoveryHint(profileName: string): string {
  return `Call start_login for profile "${profileName}" to get the existing session link. If the operator needs control and no browser tab is open, open that link with panels (kind "browser"). Otherwise wait for Hand back, or call finish_login after the operator is done.`;
}

const browserLoginDeps = {
  browserStart,
  browserStop,
  browserTabs,
  browserOpenTab,
  browserCloseTab,
  browserNavigate,
  loadConfig,
  notifyHandBack: notifyBrowserLoginHandBack,
  notifyControlRequest: notifyBrowserLoginControlRequest,
  startBackend: startBrowserLoginBackend,
  startPageWatcher: startVisualBrowserPageWatcher,
};

function normalizeProfileName(value: string): string {
  const profile = value.trim().toLowerCase();
  if (!profile) {
    throw new Error("browser profile is required");
  }
  return profile;
}

function buildVisualBrowserExtraArgs(extraArgs: string[]): string[] {
  return [
    ...extraArgs.filter(
      (arg) => arg !== VISUAL_BROWSER_NO_STARTUP_WINDOW_ARG && arg !== VISUAL_BROWSER_LEGACY_KEEP_ALIVE_ARG,
    ),
    VISUAL_BROWSER_NO_STARTUP_WINDOW_ARG,
    "--start-maximized",
    "--window-position=0,0",
    `--window-size=${LOGIN_SCREEN_WIDTH},${LOGIN_SCREEN_HEIGHT}`,
  ];
}

function loginPath(token: string): string {
  return `${LOGIN_PATH_PREFIX}/${token}/`;
}

function downloadUrl(token: string, name: string): string {
  return `${loginPath(token)}downloads/${encodeURIComponent(name)}`;
}

function listBrowserLoginDownloads(session: BrowserLoginSession): BrowserLoginDownload[] {
  try {
    return fs
      .readdirSync(session.downloadDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.toLowerCase().endsWith(".crdownload"))
      .flatMap((entry) => {
        try {
          const stats = fs.statSync(path.join(session.downloadDir, entry.name));
          return [
            {
              name: entry.name,
              size: stats.size,
              modifiedAt: stats.mtime.toISOString(),
              url: downloadUrl(session.token, entry.name),
            },
          ];
        } catch {
          return [];
        }
      })
      .toSorted((left, right) => right.modifiedAt.localeCompare(left.modifiedAt));
  } catch {
    return [];
  }
}

function decodeDownloadName(suffix: string): string | null {
  const encodedName = suffix.slice("/downloads/".length);
  if (!encodedName || encodedName.includes("/")) {
    return null;
  }
  try {
    const name = decodeURIComponent(encodedName);
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
      return null;
    }
    return name;
  } catch {
    return null;
  }
}

function encodeContentDispositionFilename(name: string): string {
  const fallback = name
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\]/g, "_")
    .trim();
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback || "download"}"; filename*=UTF-8''${encoded}`;
}

function handleBrowserLoginCapabilityCors(req: IncomingMessage, res: ServerResponse, methods: string): boolean {
  const allowedMethods = `${methods}, OPTIONS`;
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", allowedMethods);
  res.setHeader("Access-Control-Allow-Headers", "Accept, Content-Type");
  if (req.method !== "OPTIONS") {
    return false;
  }
  res.statusCode = 204;
  res.setHeader("Allow", allowedMethods);
  res.end();
  return true;
}

function serveBrowserLoginDownload(
  req: IncomingMessage,
  res: ServerResponse,
  session: BrowserLoginSession,
  suffix: string,
): void {
  if (handleBrowserLoginCapabilityCors(req, res, "GET, HEAD")) {
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET, HEAD, OPTIONS");
    res.end("Method Not Allowed");
    return;
  }
  const name = decodeDownloadName(suffix);
  if (!name || name.toLowerCase().endsWith(".crdownload")) {
    res.statusCode = 404;
    res.end("Not Found");
    return;
  }
  const filePath = path.join(session.downloadDir, name);
  let stats: fs.Stats;
  let fileDescriptor: number;
  try {
    const entryStats = fs.lstatSync(filePath);
    if (!entryStats.isFile() || entryStats.isSymbolicLink()) {
      throw new Error("download is not a regular file");
    }
    fileDescriptor = fs.openSync(filePath, "r");
    stats = fs.fstatSync(fileDescriptor);
  } catch {
    res.statusCode = 404;
    res.end("Not Found");
    return;
  }
  if (!stats.isFile()) {
    fs.closeSync(fileDescriptor);
    res.statusCode = 404;
    res.end("Not Found");
    return;
  }

  res.statusCode = 200;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Content-Length", String(stats.size));
  res.setHeader("Content-Disposition", encodeContentDispositionFilename(name));
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method === "HEAD") {
    fs.closeSync(fileDescriptor);
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath, { fd: fileDescriptor, autoClose: true });
  stream.once("error", () => {
    res.destroy();
  });
  stream.pipe(res);
}

function resolvePublicLoginUrl(path: string): string {
  const candidates = [
    process.env.PLAYER_ONE_PUBLIC_URL,
    process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL,
    readConfiguredPublicUrl(),
    process.env.PLAYER_ONE_GATEWAY_LISTEN_URL,
    // Last, and a different fact: the former sidecar's INTERNAL URL.
    process.env.PLAYER_ONE_GATEWAY_URL,
  ];
  for (const candidate of candidates) {
    const raw = candidate?.trim();
    if (!raw) {
      continue;
    }
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "ws:") {
        parsed.protocol = "http:";
      }
      if (parsed.protocol === "wss:") {
        parsed.protocol = "https:";
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        continue;
      }
      return `${parsed.origin}${path}`;
    } catch {
      // Try the next deployment URL.
    }
  }
  return path;
}

function toInfo(session: BrowserLoginSession): BrowserLoginInfo {
  const basePath = loginPath(session.token);
  const previewPath = session.viewOnly ? `${basePath}?mode=observe` : basePath;
  const downloads = listBrowserLoginDownloads(session).map((download) => ({
    ...download,
    sourcePath: path.resolve(session.downloadDir, download.name),
  }));
  return {
    active: !session.viewOnly,
    viewOnly: session.viewOnly,
    canRequestControl: session.viewOnly && Boolean(session.agentSessionKey),
    controlRequested: session.controlRequestedAt !== undefined,
    profile: session.profile,
    mode: session.mode,
    downloadDir: session.downloadDir,
    downloads,
    startedAt: new Date(session.startedAt).toISOString(),
    expiresAt: new Date(session.expiresAt).toISOString(),
    path: previewPath,
    url: resolvePublicLoginUrl(previewPath),
  };
}

function findSessionByProfile(profile: string): BrowserLoginSession | null {
  const token = tokenByProfile.get(profile); // secret-scan-ok: ephemeral in-memory lookup
  return token ? (sessionsByToken.get(token) ?? null) : null;
}

function findObserverSessionByProfile(profile: string): BrowserLoginSession | null {
  const token = observerTokenByProfile.get(profile); // secret-scan-ok: ephemeral in-memory lookup
  return token ? (sessionsByToken.get(token) ?? null) : null;
}

function forgetSession(session: BrowserLoginSession): void {
  sessionsByToken.delete(session.token);
  if (tokenByProfile.get(session.profile) === session.token) {
    tokenByProfile.delete(session.profile);
  }
  if (observerTokenByProfile.get(session.profile) === session.token) {
    observerTokenByProfile.delete(session.profile);
  }
  clearTimeout(session.timer);
}

/** Tracked like any other stop, so a call that needs the browser does not take the closing window for a running one. */
async function stopVisibleWindow(profileName: string): Promise<void> {
  const backend = getVisualBrowserBackend(profileName);
  if (backend) {
    await trackBrowserStop(browserStopKey({ name: profileName, cdpUrl: backend.cdpUrl }), () =>
      stopVisualBrowserBackend(profileName),
    );
  }
}

function scheduleSessionExpiry(session: BrowserLoginSession, ttlMs: number): void {
  clearTimeout(session.timer);
  session.expiresAt = Date.now() + ttlMs;
  session.timer = setTimeout(() => {
    if (session.viewOnly) {
      forgetSession(session);
      void browserLoginDeps.browserStop(undefined, { profile: session.profile }).catch(async () => {
        await stopVisibleWindow(session.profile).catch(() => {});
      });
      return;
    }
    void finishBrowserLogin({ profile: session.profile, resumeAutomation: true });
  }, ttlMs);
  session.timer.unref?.();
}

function resolveManagedProfile(profileName: string): {
  resolved: ResolvedBrowserConfig;
  profile: ResolvedBrowserProfile;
} {
  const cfg = browserLoginDeps.loadConfig();
  const resolved = resolveBrowserConfig(cfg.browser, cfg);
  const profile = resolveProfile(resolved, profileName);
  if (!profile) {
    throw new Error(`browser profile "${profileName}" was not found`);
  }
  if (profile.driver !== "player-one" || !profile.cdpIsLoopback) {
    throw new Error("human login requires a local Arc-managed browser profile");
  }
  return { resolved, profile };
}

export function getBrowserLoginStatus(profileName: string): BrowserLoginInfo | null {
  const profile = normalizeProfileName(profileName);
  const session = findSessionByProfile(profile) ?? findObserverSessionByProfile(profile);
  return session && getVisualBrowserBackend(profile) ? toInfo(session) : null;
}

export function isBrowserLoginActive(profileName: string): boolean {
  return findSessionByProfile(normalizeProfileName(profileName)) !== null;
}

export function touchBrowserObserve(profileName: string): void {
  const session = findObserverSessionByProfile(normalizeProfileName(profileName));
  if (session && getVisualBrowserBackend(session.profile)) {
    scheduleSessionExpiry(session, DEFAULT_LOGIN_TTL_MS);
  }
}

async function ensureVisualBrowserPage(
  profileName: string,
  options: { closeRestoredPages?: boolean } = {},
): Promise<void> {
  const pending = pageEnsuringByProfile.get(profileName);
  if (pending) {
    return await pending;
  }

  const expectedBackend = getVisualBrowserBackend(profileName);
  const promise = (async () => {
    if (!expectedBackend || getVisualBrowserBackend(profileName) !== expectedBackend) {
      return;
    }
    await browserLoginDeps.browserStart(undefined, { profile: profileName });
    if (getVisualBrowserBackend(profileName) !== expectedBackend) {
      return;
    }
    const tabs = await browserLoginDeps.browserTabs(undefined, { profile: profileName });
    if (tabs.some((tab) => (tab.type ?? "page") === "page")) {
      return;
    }
    if (!expectedBackend || getVisualBrowserBackend(profileName) !== expectedBackend) {
      return;
    }
    const opened = await browserLoginDeps.browserOpenTab(undefined, "about:blank", {
      profile: profileName,
    });
    if (options.closeRestoredPages !== false) {
      const restoredPages = (await browserLoginDeps.browserTabs(undefined, { profile: profileName })).filter(
        (tab) => (tab.type ?? "page") === "page" && tab.targetId !== opened.targetId,
      );
      for (const restored of restoredPages) {
        await browserLoginDeps.browserCloseTab(undefined, restored.targetId, {
          profile: profileName,
        });
      }
    }
  })();
  pageEnsuringByProfile.set(profileName, promise);
  try {
    await promise;
  } finally {
    if (pageEnsuringByProfile.get(profileName) === promise) {
      pageEnsuringByProfile.delete(profileName);
    }
  }
}

async function ensureVisualBrowserPageWatcher(params: {
  resolved: ResolvedBrowserConfig;
  profile: ResolvedBrowserProfile;
  backend: BrowserLoginBackend;
}): Promise<void> {
  if (pageWatcherByBackend.has(params.backend)) {
    return;
  }
  const pending = pageWatcherStartingByBackend.get(params.backend);
  if (pending) {
    return await pending;
  }

  const promise = (async () => {
    const watcher = await browserLoginDeps.startPageWatcher({
      cdpUrl: params.backend.cdpUrl,
      ssrfPolicy: params.resolved.ssrfPolicy,
      onLastPageClosed: async () => {
        const session = findSessionByProfile(params.profile.name);
        if (
          params.backend.stopping ||
          getVisualBrowserBackend(params.profile.name) !== params.backend ||
          !session ||
          session.viewOnly
        ) {
          return;
        }
        await handBackBrowserLogin(session);
      },
    });
    if (params.backend.stopping || getVisualBrowserBackend(params.profile.name) !== params.backend) {
      watcher.dispose();
      return;
    }

    const stopBackend = params.backend.stop;
    params.backend.stop = async () => {
      await stopBackend();
      if (pageWatcherByBackend.get(params.backend) === watcher) {
        pageWatcherByBackend.delete(params.backend);
        watcher.dispose();
      }
    };
    pageWatcherByBackend.set(params.backend, watcher);
  })();
  pageWatcherStartingByBackend.set(params.backend, promise);
  pageWatcherStarts.add(promise);
  try {
    await promise;
  } finally {
    if (pageWatcherStartingByBackend.get(params.backend) === promise) {
      pageWatcherStartingByBackend.delete(params.backend);
    }
    pageWatcherStarts.delete(promise);
  }
}

async function ensureVisualBackend(params: {
  resolved: ResolvedBrowserConfig;
  profile: ResolvedBrowserProfile;
  startUrl?: string;
}): Promise<BrowserLoginBackend> {
  const existing = getVisualBrowserBackend(params.profile.name);
  if (existing) {
    await ensureVisualBrowserPageWatcher({ ...params, backend: existing });
    await ensureVisualBrowserPage(params.profile.name);
    if (getVisualBrowserBackend(params.profile.name) !== existing) {
      return await ensureVisualBackend(params);
    }
    if (params.startUrl) {
      await browserLoginDeps.browserNavigate(undefined, {
        profile: params.profile.name,
        url: params.startUrl,
      });
      if (getVisualBrowserBackend(params.profile.name) !== existing) {
        return await ensureVisualBackend(params);
      }
    }
    return existing;
  }

  const starting = backendStartingByProfile.get(params.profile.name);
  if (starting) {
    const backend = await starting;
    if (getVisualBrowserBackend(params.profile.name) !== backend) {
      return await ensureVisualBackend(params);
    }
    await ensureVisualBrowserPage(params.profile.name);
    if (getVisualBrowserBackend(params.profile.name) !== backend) {
      return await ensureVisualBackend(params);
    }
    if (params.startUrl) {
      await browserLoginDeps.browserNavigate(undefined, {
        profile: params.profile.name,
        url: params.startUrl,
      });
      if (getVisualBrowserBackend(params.profile.name) !== backend) {
        return await ensureVisualBackend(params);
      }
    }
    return backend;
  }

  const promise = (async () => {
    const startUrl =
      params.startUrl ??
      (await browserLoginDeps.browserTabs(undefined, { profile: params.profile.name }).catch(() => [])).find(
        (tab) => (tab.type === undefined || tab.type === "page") && tab.url && tab.url !== "about:blank",
      )?.url;
    let stopped = false;
    let backend: BrowserLoginBackend | null = null;
    try {
      // One stop until the window is registered: a call let go in between would
      // launch a browser on the port the window needs. No longer than that,
      // because everything below asks for the browser itself.
      backend = await trackBrowserStop(browserStopKey(params.profile), async () => {
        await browserLoginDeps.browserStop(undefined, { profile: params.profile.name });
        stopped = true;
        const started = await browserLoginDeps.startBackend({ ...params, startUrl });
        registerVisualBrowserBackend(params.profile.name, started);
        return started;
      });
      await ensureVisualBrowserPageWatcher({ ...params, backend });
      await ensureVisualBrowserPage(params.profile.name, { closeRestoredPages: false });
      if (startUrl) {
        await browserLoginDeps.browserNavigate(undefined, {
          profile: params.profile.name,
          url: startUrl,
        });
      }
      return backend;
    } catch (error) {
      if (backend) {
        await stopVisibleWindow(params.profile.name).catch(() => {});
      }
      if (stopped) {
        await browserLoginDeps.browserStart(undefined, { profile: params.profile.name }).catch(() => {});
      }
      throw error;
    }
  })();
  backendStartingByProfile.set(params.profile.name, promise);
  try {
    return await promise;
  } finally {
    if (backendStartingByProfile.get(params.profile.name) === promise) {
      backendStartingByProfile.delete(params.profile.name);
    }
  }
}

function syncBrowserLoginSessionBackend(session: BrowserLoginSession, backend: BrowserLoginBackend): void {
  delete session.noVncPassword;
  Object.assign(session, backend);
}

function createBrowserLoginSession(params: {
  profile: string;
  backend: BrowserLoginBackend;
  viewOnly: boolean;
  ttlMs: number;
  agentSessionKey?: string;
}): BrowserLoginSession {
  const token = randomBytes(24).toString("base64url"); // secret-scan-ok: generated capability
  const startedAt = Date.now();
  const session: BrowserLoginSession = {
    ...params.backend,
    token,
    profile: params.profile,
    viewOnly: params.viewOnly,
    ...(params.agentSessionKey?.trim() ? { agentSessionKey: params.agentSessionKey.trim() } : {}),
    controlRequestSequence: 0,
    handBackSequence: 0,
    startedAt,
    expiresAt: startedAt,
  };
  sessionsByToken.set(token, session);
  scheduleSessionExpiry(session, params.ttlMs);
  return session;
}

export async function startBrowserObserve(params: {
  profile: string;
  startUrl?: string;
  ttlMs?: number;
  agentSessionKey?: string;
}): Promise<BrowserLoginInfo> {
  const profileName = normalizeProfileName(params.profile);
  if (findSessionByProfile(profileName)) {
    throw new Error(
      `profile "${profileName}" is already in a human login session. ${humanLoginSessionRecoveryHint(profileName)}`,
    );
  }
  let existing = findObserverSessionByProfile(profileName);
  if (existing && getVisualBrowserBackend(profileName)) {
    const { resolved, profile } = resolveManagedProfile(profileName);
    const backend = await ensureVisualBackend({
      resolved,
      profile,
      startUrl: params.startUrl?.trim() || undefined,
    });
    if (findObserverSessionByProfile(profileName) !== existing) {
      return await startBrowserObserve(params);
    }
    if (existing.noVncPassword !== backend.noVncPassword) {
      forgetSession(existing);
      return await startBrowserObserve(params);
    }
    syncBrowserLoginSessionBackend(existing, backend);
    if (params.agentSessionKey?.trim()) {
      existing.agentSessionKey = params.agentSessionKey.trim();
    }
    scheduleSessionExpiry(existing, Math.max(60_000, Math.min(params.ttlMs ?? DEFAULT_LOGIN_TTL_MS, 2 * 60 * 60_000)));
    return toInfo(existing);
  }
  if (existing) {
    forgetSession(existing);
  }
  const { resolved, profile } = resolveManagedProfile(profileName);
  const backend = await ensureVisualBackend({
    resolved,
    profile,
    startUrl: params.startUrl?.trim() || undefined,
  });
  if (findSessionByProfile(profileName)) {
    throw new Error(
      `profile "${profileName}" entered a human login session while observation was starting. ${humanLoginSessionRecoveryHint(profileName)}`,
    );
  }
  existing = findObserverSessionByProfile(profileName);
  if (existing) {
    if (existing.noVncPassword !== backend.noVncPassword) {
      forgetSession(existing);
      return await startBrowserObserve(params);
    }
    syncBrowserLoginSessionBackend(existing, backend);
    if (params.agentSessionKey?.trim()) {
      existing.agentSessionKey = params.agentSessionKey.trim();
    }
    return toInfo(existing);
  }
  const ttlMs = Math.max(60_000, Math.min(params.ttlMs ?? DEFAULT_LOGIN_TTL_MS, 2 * 60 * 60_000));
  const session = createBrowserLoginSession({
    profile: profileName,
    backend,
    viewOnly: true,
    ttlMs,
    agentSessionKey: params.agentSessionKey,
  });
  observerTokenByProfile.set(profileName, session.token);
  return toInfo(session);
}

export async function startBrowserLogin(params: {
  profile: string;
  startUrl?: string;
  ttlMs?: number;
  agentSessionKey?: string;
}): Promise<BrowserLoginInfo> {
  const profileName = normalizeProfileName(params.profile);
  const active = findSessionByProfile(profileName);
  if (active && getVisualBrowserBackend(profileName)) {
    const { resolved, profile } = resolveManagedProfile(profileName);
    const backend = await ensureVisualBackend({
      resolved,
      profile,
    });
    if (findSessionByProfile(profileName) !== active) {
      return await startBrowserLogin(params);
    }
    if (active.noVncPassword !== backend.noVncPassword) {
      forgetSession(active);
      return await startBrowserLogin(params);
    }
    syncBrowserLoginSessionBackend(active, backend);
    return toInfo(active);
  }
  if (active) {
    forgetSession(active);
  }
  const { resolved, profile } = resolveManagedProfile(profileName);
  const backend = await ensureVisualBackend({
    resolved,
    profile,
    startUrl: params.startUrl?.trim() || undefined,
  });
  const concurrent = findSessionByProfile(profileName);
  if (concurrent) {
    if (concurrent.noVncPassword !== backend.noVncPassword) {
      forgetSession(concurrent);
      return await startBrowserLogin(params);
    }
    syncBrowserLoginSessionBackend(concurrent, backend);
    return toInfo(concurrent);
  }
  const ttlMs = Math.max(60_000, Math.min(params.ttlMs ?? DEFAULT_LOGIN_TTL_MS, 2 * 60 * 60_000));
  let observer = findObserverSessionByProfile(profileName);
  if (observer && observer.noVncPassword !== backend.noVncPassword) {
    forgetSession(observer);
    observer = null;
  }
  const session =
    observer ??
    createBrowserLoginSession({
      profile: profileName,
      backend,
      viewOnly: false,
      ttlMs,
      agentSessionKey: params.agentSessionKey,
    });
  if (observer) {
    syncBrowserLoginSessionBackend(session, backend);
    observerTokenByProfile.delete(profileName);
    session.viewOnly = false;
    delete session.controlRequestedAt;
    if (params.agentSessionKey?.trim()) {
      session.agentSessionKey = params.agentSessionKey.trim();
    }
    scheduleSessionExpiry(session, ttlMs);
  }
  tokenByProfile.set(profileName, session.token);
  return toInfo(session);
}

export async function finishBrowserLogin(params: {
  profile: string;
  resumeAutomation?: boolean;
}): Promise<{ ok: true; profile: string; resumed: boolean }> {
  const profile = normalizeProfileName(params.profile);
  const activeSession = findSessionByProfile(profile);
  const session = activeSession ?? findObserverSessionByProfile(profile);
  if (!session) {
    return { ok: true, profile, resumed: false };
  }
  if (!activeSession) {
    if (params.resumeAutomation !== false) {
      return { ok: true, profile, resumed: false };
    }
    await stopVisibleWindow(profile);
    forgetSession(session);
    return { ok: true, profile, resumed: false };
  }
  const resumeAutomation = params.resumeAutomation !== false;
  if (resumeAutomation) {
    tokenByProfile.delete(profile);
    session.viewOnly = true;
    delete session.controlRequestedAt;
    observerTokenByProfile.set(profile, session.token);
    scheduleSessionExpiry(session, DEFAULT_LOGIN_TTL_MS);
    await ensureVisualBrowserPage(profile);
  } else {
    await stopVisibleWindow(profile);
    forgetSession(session);
  }
  return { ok: true, profile, resumed: resumeAutomation };
}

export async function stopAllBrowserLoginSessions(): Promise<void> {
  const startingBackends = [...backendStartingByProfile.values()];
  const ensuringPages = [...pageEnsuringByProfile.values()];
  const startingPageWatchers = [...pageWatcherStarts];
  const sessions = [...sessionsByToken.values()];
  sessionsByToken.clear();
  tokenByProfile.clear();
  observerTokenByProfile.clear();
  for (const session of sessions) {
    clearTimeout(session.timer);
  }
  await Promise.allSettled([...startingBackends, ...ensuringPages, ...startingPageWatchers]);
  await stopAllVisualBrowserBackends();
}

async function notifyBrowserLoginHandBack(params: {
  sessionKey: string;
  profile: string;
  idempotencyKey: string;
}): Promise<void> {
  const runtime = createPluginRuntime({ allowGatewaySessionInputBinding: true });
  await runtime.sessionInput.deliver({
    sessionKey: params.sessionKey,
    idempotencyKey: params.idempotencyKey,
    steerMode: "interrupt",
    input: {
      kind: "system",
      type: "browser-handback",
      text: `The user has finished their browser step and signalled that automation may interact again using managed browser profile "${params.profile}". Check the current page state before acting.`,
      data: {
        source: "browser-login",
        event: "hand-back",
        profile: params.profile,
      },
    },
  });
}

async function notifyBrowserLoginControlRequest(params: {
  sessionKey: string;
  profile: string;
  idempotencyKey: string;
}): Promise<void> {
  const runtime = createPluginRuntime({ allowGatewaySessionInputBinding: true });
  await runtime.sessionInput.deliver({
    sessionKey: params.sessionKey,
    idempotencyKey: params.idempotencyKey,
    steerMode: "interrupt",
    input: {
      kind: "system",
      type: "browser-control-request",
      text: `The operator requested mouse and keyboard control of the visible managed browser profile "${params.profile}". Call oc_browser with action "start_login" for that same profile now. Make only that tool call: do not open another tab, because the existing browser tab becomes interactive automatically. Do not automate browser input again until the operator hands it back.`,
      data: {
        source: "browser-login",
        event: "control-request",
        profile: params.profile,
      },
    },
  });
}

async function requestBrowserLoginControl(session: BrowserLoginSession): Promise<{
  ok: true;
  profile: string;
  requested: boolean;
  notified: boolean;
}> {
  if (!session.viewOnly) {
    return { ok: true, profile: session.profile, requested: false, notified: false };
  }
  const agentSessionKey = session.agentSessionKey;
  if (!agentSessionKey) {
    throw new Error("This browser preview is not linked to an active agent session");
  }
  if (session.controlRequestedAt !== undefined) {
    return { ok: true, profile: session.profile, requested: true, notified: false };
  }
  session.controlRequestSequence += 1;
  session.controlRequestedAt = Date.now();
  const idempotencyKey = `browser-control-request:${session.profile}:${session.startedAt}:${session.controlRequestSequence}`;
  try {
    await browserLoginDeps.notifyControlRequest({
      sessionKey: agentSessionKey,
      profile: session.profile,
      idempotencyKey,
    });
  } catch (error) {
    delete session.controlRequestedAt;
    throw error;
  }
  return { ok: true, profile: session.profile, requested: true, notified: true };
}

async function handBackBrowserLogin(session: BrowserLoginSession): Promise<{
  ok: true;
  profile: string;
  resumed: boolean;
  notified: boolean;
}> {
  const backend = getVisualBrowserBackend(session.profile);
  if (session.viewOnly || findSessionByProfile(session.profile) !== session || !backend || backend.stopping) {
    return { ok: true, profile: session.profile, resumed: false, notified: false };
  }
  session.handBackSequence += 1;
  const idempotencyKey = `browser-handback:${session.profile}:${session.startedAt}:${session.handBackSequence}`;
  const agentSessionKey = session.agentSessionKey;
  const result = await finishBrowserLogin({
    profile: session.profile,
    resumeAutomation: true,
  });
  if (!agentSessionKey) {
    return { ...result, notified: false };
  }
  await browserLoginDeps.notifyHandBack({
    sessionKey: agentSessionKey,
    profile: session.profile,
    idempotencyKey,
  });
  return { ...result, notified: true };
}

function parseLoginRequest(urlValue: string | undefined): {
  session: BrowserLoginSession | null;
  suffix: string;
  search: string;
} | null {
  const url = new URL(urlValue ?? "/", "http://localhost");
  const match = url.pathname.match(/^\/v1\/browser-login\/([A-Za-z0-9_-]+)(\/.*)?$/);
  if (!match) {
    return null;
  }
  const session = sessionsByToken.get(match[1] ?? "") ?? null;
  return { session, suffix: match[2] || "/", search: url.search };
}

export function handleBrowserLoginHttpRequest(req: IncomingMessage, res: ServerResponse): boolean {
  const parsed = parseLoginRequest(req.url);
  if (!parsed) {
    return false;
  }
  if (parsed.suffix === "/status") {
    if (handleBrowserLoginCapabilityCors(req, res, "GET, HEAD")) {
      return true;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      res.setHeader("Allow", "GET, HEAD, OPTIONS");
      res.end("Method Not Allowed");
      return true;
    }
    const active = Boolean(parsed.session && getVisualBrowserBackend(parsed.session.profile));
    const downloads = active && parsed.session ? listBrowserLoginDownloads(parsed.session) : [];
    const viewOnly = parsed.session?.viewOnly ?? true;
    const canRequestControl = active && viewOnly && Boolean(parsed.session?.agentSessionKey);
    const controlRequested = active && parsed.session?.controlRequestedAt !== undefined;
    res.statusCode = active ? 200 : 410;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json");
    res.end(
      req.method === "HEAD"
        ? undefined
        : JSON.stringify({
            active,
            viewOnly,
            canRequestControl,
            controlRequested,
            downloads,
          }),
    );
    return true;
  }
  if (!parsed.session) {
    res.statusCode = 404;
    res.end("Not Found");
    return true;
  }
  if (parsed.suffix === "/") {
    const path = loginPath(parsed.session.token);
    const wsPath = `${path.slice(1)}websockify`;
    const query = new URLSearchParams({
      autoconnect: "1",
      reconnect: "1",
      resize: "remote",
      view_only: parsed.session.viewOnly ? "1" : "0",
      path: wsPath,
    });
    const fragment = new URLSearchParams();
    if (parsed.session.noVncPassword?.trim()) {
      fragment.set("password", parsed.session.noVncPassword);
    }
    res.statusCode = 302;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Location",
      `${path}vnc.html?${query.toString()}${fragment.size > 0 ? `#${fragment.toString()}` : ""}`,
    );
    res.end();
    return true;
  }
  if (parsed.suffix.startsWith("/downloads/")) {
    serveBrowserLoginDownload(req, res, parsed.session, parsed.suffix);
    return true;
  }
  if (parsed.suffix === "/hand-back") {
    if (handleBrowserLoginCapabilityCors(req, res, "POST")) {
      return true;
    }
    if (req.method !== "POST") {
      res.statusCode = 405;
      res.setHeader("Allow", "POST, OPTIONS");
      res.end("Method Not Allowed");
      return true;
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json");
    void handBackBrowserLogin(parsed.session).then(
      (result) => {
        res.statusCode = 200;
        res.end(JSON.stringify(result));
      },
      (error) => {
        res.statusCode = 502;
        res.end(
          JSON.stringify({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      },
    );
    return true;
  }
  if (parsed.suffix === "/request-control") {
    if (handleBrowserLoginCapabilityCors(req, res, "POST")) {
      return true;
    }
    if (req.method !== "POST") {
      res.statusCode = 405;
      res.setHeader("Allow", "POST, OPTIONS");
      res.end("Method Not Allowed");
      return true;
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json");
    void requestBrowserLoginControl(parsed.session).then(
      (result) => {
        res.statusCode = 200;
        res.end(JSON.stringify(result));
      },
      (error) => {
        res.statusCode = 409;
        res.end(
          JSON.stringify({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      },
    );
    return true;
  }
  if (parsed.suffix === NOVNC_CLIPBOARD_BRIDGE_SUFFIX) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      res.setHeader("Allow", "GET, HEAD");
      res.end("Method Not Allowed");
      return true;
    }
    res.statusCode = 200;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    res.end(req.method === "HEAD" ? undefined : renderNoVncClipboardBridge(!parsed.session.viewOnly));
    return true;
  }

  const upstream = requestHttp({
    host: "127.0.0.1",
    port: parsed.session.noVncPort,
    method: req.method,
    path: `${parsed.suffix}${parsed.search}`,
    headers: { ...req.headers, host: `127.0.0.1:${parsed.session.noVncPort}` },
  });
  upstream.on("response", (upstreamResponse) => {
    const statusCode = upstreamResponse.statusCode ?? 502;
    const contentType = upstreamResponse.headers["content-type"] ?? "";
    const contentEncoding = upstreamResponse.headers["content-encoding"] ?? "";
    const shouldInjectBridge =
      parsed.suffix === "/vnc.html" &&
      statusCode >= 200 &&
      statusCode < 300 &&
      contentType.toLowerCase().includes("text/html") &&
      !contentEncoding;
    if (!shouldInjectBridge) {
      res.writeHead(statusCode, upstreamResponse.headers);
      upstreamResponse.pipe(res);
      return;
    }

    const chunks: Buffer[] = [];
    upstreamResponse.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    upstreamResponse.on("end", () => {
      const html = injectNoVncClipboardBridge(Buffer.concat(chunks).toString("utf8"));
      const headers = { ...upstreamResponse.headers };
      delete headers["content-length"];
      headers["cache-control"] = "no-store";
      headers["content-length"] = String(Buffer.byteLength(html));
      res.writeHead(statusCode, headers);
      res.end(req.method === "HEAD" ? undefined : html);
    });
  });
  upstream.on("error", () => {
    if (!res.headersSent) {
      res.statusCode = 502;
    }
    res.end("Browser login unavailable");
  });
  req.pipe(upstream);
  return true;
}

function writeUpgradeFailure(socket: Duplex, status: "404 Not Found" | "502 Bad Gateway"): void {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

export function handleBrowserLoginUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
  const parsed = parseLoginRequest(req.url);
  if (!parsed) {
    return false;
  }
  if (!parsed.session) {
    writeUpgradeFailure(socket, "404 Not Found");
    return true;
  }
  const session = parsed.session;
  const upstream = net.connect(session.noVncPort, "127.0.0.1");
  upstream.once("connect", () => {
    const requestLine = `${req.method ?? "GET"} ${parsed.suffix}${parsed.search} HTTP/${req.httpVersion}\r\n`;
    const headers: string[] = [];
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      const name = req.rawHeaders[index] ?? "";
      const value = req.rawHeaders[index + 1] ?? "";
      const headerValue = name.toLowerCase() === "host" ? `127.0.0.1:${session.noVncPort}` : value;
      headers.push(`${name.toLowerCase() === "host" ? "Host" : name}: ${headerValue}`);
    }
    upstream.write(`${requestLine}${headers.join("\r\n")}\r\n\r\n`);
    if (head.length > 0) {
      upstream.write(head);
    }
    socket.pipe(upstream).pipe(socket);
  });
  upstream.once("error", () => writeUpgradeFailure(socket, "502 Bad Gateway"));
  return true;
}

async function allocateLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitForPort(port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await new Promise<boolean>((resolve) => {
      const socket = new net.Socket();
      socket.setTimeout(250);
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("timeout", () => {
        socket.destroy();
        resolve(false);
      });
      socket.once("error", () => resolve(false));
      socket.connect(port, "127.0.0.1");
    });
    if (ready) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for browser login port ${port}`);
}

async function waitForNoVncHttp(port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(value);
      };
      const request = requestHttp(
        {
          host: "127.0.0.1",
          port,
          method: "GET",
          path: "/vnc.html",
        },
        (response) => {
          const statusCode = response.statusCode ?? 0;
          response.resume();
          response.once("end", () => finish(statusCode >= 200 && statusCode < 400));
          response.once("aborted", () => finish(false));
        },
      );
      request.setTimeout(500, () => {
        request.destroy();
        finish(false);
      });
      request.once("error", () => finish(false));
      request.end();
    });
    if (ready) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for browser login HTTP service on port ${port}`);
}

function stopChild(child: ChildProcess | null | undefined): void {
  const pid = child?.pid;
  if (typeof pid === "number" && pid > 0 && child?.exitCode === null) {
    killProcessTree(pid, { graceMs: 250 });
  }
}

function reserveDisplayNumber(): number {
  for (let displayNumber = 100; displayNumber < 1_000; displayNumber += 1) {
    if (RESERVED_DISPLAY_NUMBERS.has(displayNumber)) {
      continue;
    }
    if (fs.existsSync(`/tmp/.X11-unix/X${displayNumber}`)) {
      continue;
    }
    if (fs.existsSync(`/tmp/.X${displayNumber}-lock`)) {
      continue;
    }
    RESERVED_DISPLAY_NUMBERS.add(displayNumber);
    return displayNumber;
  }
  throw new Error("no free browser login display is available");
}

async function writeTigerVncPasswordFile(password: string, outputPath: string): Promise<void> {
  const executable = process.env.PLAYER_ONE_VNCPASSWD_PATH?.trim() || "vncpasswd";
  const child = spawn(executable, ["-f"], { stdio: ["pipe", "pipe", "pipe"] });
  const stdout: Buffer[] = [];
  let stderr = "";
  child.stdout?.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
  child.stderr?.on("data", (chunk) => (stderr += String(chunk)));
  child.stdin?.end(`${password}\n`);
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`vncpasswd exited (${code}): ${stderr.trim()}`));
      }
    });
  });
  fs.writeFileSync(outputPath, Buffer.concat(stdout), { mode: 0o600 });
}

async function waitForXDisplay(display: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await runCommand(
      process.env.PLAYER_ONE_XSET_PATH?.trim() || "xset",
      ["-display", display, "q"],
      500,
    ).then(
      () => true,
      () => false,
    );
    if (ready) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for browser login display ${display}`);
}

/**
 * Wait until a window manager owns the selection on `display`.
 *
 * The maximise rule only reaches a window if openbox is already managing the
 * display when that window maps. Chromium is launched immediately after openbox
 * is spawned, so without this wait an early window can map into an unmanaged
 * display and keep whatever size Chromium asked for. Returns false rather than
 * throwing: a visual browser without a window manager is degraded, not broken.
 */
async function waitForWindowManager(display: string, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const info = await runCommand(process.env.PLAYER_ONE_WMCTRL_PATH?.trim() || "wmctrl", ["-m"], 2_000, {
      DISPLAY: display,
    }).catch(() => "");
    if (/^Name:/m.test(info)) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function startTigerVnc(): Promise<{
  child: ChildProcess;
  display: string;
  displayNumber: number;
  password: string;
  passwordDir: string;
  vncPort: number;
}> {
  try {
    fs.mkdirSync("/tmp/.X11-unix", { recursive: true, mode: 0o1777 });
    fs.chmodSync("/tmp/.X11-unix", 0o1777);
  } catch {
    // Existing system-owned X11 socket directories are already usable.
  }
  const displayNumber = reserveDisplayNumber();
  const display = `:${displayNumber}`;
  const vncPort = await allocateLoopbackPort();
  const password = generateNoVncPassword(); // secret-scan-ok: generated ephemeral VNC credential
  const passwordDir = createManagedTempDirSync("browser-login");
  const passwordFile = `${passwordDir}/passwd`;
  let child: ChildProcess | null = null;
  try {
    await writeTigerVncPasswordFile(password, passwordFile);
    child = spawnService(process.env.PLAYER_ONE_XTIGERVNC_PATH?.trim() || "Xtigervnc", [
      display,
      "-geometry",
      `${LOGIN_SCREEN_WIDTH}x${LOGIN_SCREEN_HEIGHT}`,
      "-depth",
      "24",
      "-rfbport",
      String(vncPort),
      "-rfbauth",
      passwordFile,
      "-SecurityTypes",
      "VncAuth",
      "-localhost",
      "yes",
      "-AlwaysShared",
      "-AcceptSetDesktopSize",
      "-ac",
      "-nolisten",
      "tcp",
    ]);
    await waitForPort(vncPort);
    await waitForXDisplay(display);
    return { child, display, displayNumber, password, passwordDir, vncPort };
  } catch (error) {
    stopChild(child);
    RESERVED_DISPLAY_NUMBERS.delete(displayNumber);
    fs.rmSync(passwordDir, { recursive: true, force: true });
    throw error;
  }
}

function spawnService(command: string, args: string[], options: { env?: NodeJS.ProcessEnv } = {}): ChildProcess {
  return spawn(command, args, {
    stdio: ["ignore", "ignore", "pipe"],
    ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
  });
}

function createVisualBrowserDownloadDirectory(userDataDir: string): {
  directoryName: string;
  hostPath: string;
} {
  const directoryName = randomBytes(8).toString("hex");
  const hostPath = path.join(userDataDir, BROWSER_DOWNLOADS_DIRECTORY, directoryName);
  fs.mkdirSync(hostPath, { recursive: true });
  return { directoryName, hostPath };
}

function prepareVisualBrowserDownloadPreferences(userDataDir: string, downloadPath: string): void {
  const defaultProfileDir = path.join(userDataDir, "Default");
  const preferencesPath = path.join(defaultProfileDir, "Preferences");
  fs.mkdirSync(defaultProfileDir, { recursive: true });

  let preferences: Record<string, unknown> = {};
  if (fs.existsSync(preferencesPath)) {
    const parsed = JSON.parse(fs.readFileSync(preferencesPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Chromium preferences are not an object: ${preferencesPath}`);
    }
    preferences = parsed as Record<string, unknown>;
  }

  const download =
    preferences.download && typeof preferences.download === "object" && !Array.isArray(preferences.download)
      ? (preferences.download as Record<string, unknown>)
      : {};
  download.default_directory = downloadPath;
  download.directory_upgrade = true;
  download.prompt_for_download = false;
  preferences.download = download;

  const savefile =
    preferences.savefile && typeof preferences.savefile === "object" && !Array.isArray(preferences.savefile)
      ? (preferences.savefile as Record<string, unknown>)
      : {};
  savefile.default_directory = downloadPath;
  preferences.savefile = savefile;

  const temporaryPath = path.join(
    defaultProfileDir,
    `.Preferences.player-one-download-${process.pid}-${randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(preferences)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(temporaryPath, preferencesPath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

async function applyVisualBrowserDownloadBehavior(send: CdpSendFn, downloadPath: string): Promise<void> {
  await send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath,
    eventsEnabled: true,
  });
}

async function startLocalBrowserLoginBackend(params: {
  resolved: ResolvedBrowserConfig;
  profile: ResolvedBrowserProfile;
  startUrl?: string;
}): Promise<BrowserLoginBackend> {
  const userDataDir = resolvePlayerOneUserDataDir(params.profile.name, params.profile.userDataDir);
  const downloads = createVisualBrowserDownloadDirectory(userDataDir);
  prepareVisualBrowserDownloadPreferences(userDataDir, downloads.hostPath);
  const tigerVnc = await startTigerVnc();
  const openboxConfigDir = createManagedTempDirSync("browser-login-openbox");
  let chrome: Awaited<ReturnType<typeof launchPlayerOneChrome>> | null = null;
  let openbox: ChildProcess | null = null;
  let websockify: ChildProcess | null = null;
  try {
    // The maximise rule has to be in place before any window maps: Chromium is
    // launched with --no-startup-window, so its windows are created later over
    // CDP and openbox is the only thing that sees them (#672).
    const openboxConfigPath = writeVisualBrowserOpenboxConfig(openboxConfigDir);
    openbox = spawnService(
      process.env.PLAYER_ONE_OPENBOX_PATH?.trim() || "openbox",
      visualBrowserOpenboxArgs(openboxConfigPath),
      { env: { DISPLAY: tigerVnc.display } },
    );
    if (!(await waitForWindowManager(tigerVnc.display))) {
      log.warn(`openbox did not claim display ${tigerVnc.display}; visual browser windows may not open maximised`);
    }
    chrome = await launchPlayerOneChrome(
      {
        ...params.resolved,
        headless: false,
        extraArgs: buildVisualBrowserExtraArgs(params.resolved.extraArgs),
      },
      params.profile,
      {
        env: { DISPLAY: tigerVnc.display },
      },
    );
    const noVncPort = await allocateLoopbackPort();
    websockify = spawnService(process.env.PLAYER_ONE_WEBSOCKIFY_PATH?.trim() || "websockify", [
      `--web=${process.env.PLAYER_ONE_NOVNC_WEB_ROOT?.trim() || "/usr/share/novnc"}`,
      `127.0.0.1:${noVncPort}`,
      `127.0.0.1:${tigerVnc.vncPort}`,
    ]);
    await waitForNoVncHttp(noVncPort);
    return {
      mode: "local",
      noVncPort,
      noVncPassword: tigerVnc.password, // secret-scan-ok: generated ephemeral VNC credential
      cdpUrl: params.profile.cdpUrl,
      downloadDir: downloads.hostPath,
      onAutomationAttached: async (send) => {
        await applyVisualBrowserDownloadBehavior(send, downloads.hostPath);
      },
      stop: async () => {
        stopChild(websockify);
        if (chrome) {
          await stopPlayerOneChrome(chrome);
        }
        stopChild(openbox);
        stopChild(tigerVnc.child);
        RESERVED_DISPLAY_NUMBERS.delete(tigerVnc.displayNumber);
        fs.rmSync(tigerVnc.passwordDir, { recursive: true, force: true });
        fs.rmSync(openboxConfigDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    stopChild(websockify);
    if (chrome) {
      await stopPlayerOneChrome(chrome).catch(() => stopChild(chrome?.proc));
    }
    stopChild(openbox);
    stopChild(tigerVnc.child);
    RESERVED_DISPLAY_NUMBERS.delete(tigerVnc.displayNumber);
    fs.rmSync(tigerVnc.passwordDir, { recursive: true, force: true });
    fs.rmSync(openboxConfigDir, { recursive: true, force: true });
    throw error;
  }
}

async function runCommand(
  command: string,
  args: string[],
  timeoutMs = 20_000,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      stopChild(child);
      reject(new Error(`${command} timed out`));
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr?.on("data", (chunk) => (stderr += String(chunk)));
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new Error(`${command} exited ${code}: ${stderr.trim()}`));
      }
    });
  });
}

async function resolveDockerBrowserProcessOwner(
  docker: string,
  containerId: string,
  userDataDir: string,
  run: typeof runCommand = runCommand,
  readStartTimeTicks: typeof readBrowserProcessStartTimeTicks = readBrowserProcessStartTimeTicks,
): Promise<VisualBrowserProcessOwner> {
  const rawPid = await run(docker, ["inspect", "--format", "{{.State.Pid}}", containerId], 10_000);
  if (!/^[1-9]\d*$/.test(rawPid)) {
    throw new Error("Docker did not provide a valid browser container host PID");
  }
  const rootPid = Number.parseInt(rawPid, 10);
  if (!Number.isSafeInteger(rootPid) || rootPid <= 1) {
    throw new Error("Docker provided an unsafe browser container host PID");
  }
  const rootStartTimeTicks = readStartTimeTicks(rootPid);
  if (!rootStartTimeTicks) {
    throw new Error("Browser container process identity is unavailable");
  }
  return { rootPid, rootStartTimeTicks, userDataDir };
}

async function stopDockerBrowserLoginContainer(
  docker: string,
  containerId: string,
  run: typeof runCommand = runCommand,
  requestBrowserClose?: () => Promise<void>,
): Promise<void> {
  await requestBrowserClose?.().catch(() => {});
  try {
    await run(docker, ["stop", "--time", "15", containerId], 20_000);
    return;
  } catch (stopError) {
    try {
      await run(docker, ["rm", "-f", containerId]);
      return;
    } catch (removeError) {
      let remainingContainers: string;
      try {
        remainingContainers = await run(docker, ["ps", "-aq", "--no-trunc", "--filter", `id=${containerId}`]);
      } catch (verifyError) {
        // oxlint-disable-next-line preserve-caught-error -- the AggregateError already carries `cause` and both errors.
        throw new AggregateError(
          [stopError, removeError, verifyError],
          `Failed to stop or verify browser login container ${containerId}.`,
          { cause: verifyError },
        );
      }
      const stillExists = remainingContainers.split(/\s+/).filter(Boolean).includes(containerId);
      if (stillExists) {
        // oxlint-disable-next-line preserve-caught-error -- the AggregateError already carries `cause` and both errors.
        throw new AggregateError(
          [stopError, removeError],
          `Failed to stop browser login container ${containerId}; it is still present.`,
          { cause: removeError },
        );
      }
    }
  }
}

async function configureDockerBrowserDownloadFallback(
  docker: string,
  containerId: string,
  containerDownloadDir: string,
  run: typeof runCommand = runCommand,
): Promise<void> {
  const script = [
    "set -eu",
    'target="$1"',
    'fallback="$HOME/Downloads"',
    'mkdir -p "$target"',
    'if [ -L "$fallback" ]; then rm "$fallback";',
    'elif [ -d "$fallback" ]; then rmdir "$fallback";',
    'elif [ -e "$fallback" ]; then echo "download fallback is not a directory" >&2; exit 1;',
    "fi",
    'ln -s "$target" "$fallback"',
  ].join("\n");
  await run(
    docker,
    ["exec", containerId, "sh", "-c", script, "player-one-download-fallback", containerDownloadDir],
    10_000,
  );
}

async function requestVisualBrowserCloseByCdp(params: {
  resolved: ResolvedBrowserConfig;
  profile: ResolvedBrowserProfile;
}): Promise<void> {
  const deadline = Date.now() + DOCKER_BROWSER_CLOSE_TIMEOUT_MS;
  const wsUrl = await getChromeWebSocketUrl(
    params.profile.cdpUrl,
    DOCKER_BROWSER_CLOSE_TIMEOUT_MS,
    params.resolved.ssrfPolicy,
  ).catch(() => null);
  if (!wsUrl) {
    return;
  }
  await withCdpSocket(
    wsUrl,
    async (send) => {
      await Promise.race([
        send("Browser.close").catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
      ]);
    },
    { handshakeTimeoutMs: DOCKER_BROWSER_CLOSE_TIMEOUT_MS },
  ).catch(() => {});
  while (Date.now() < deadline) {
    if (
      !(await isChromeReachable(
        params.profile.cdpUrl,
        Math.min(250, Math.max(1, deadline - Date.now())),
        params.resolved.ssrfPolicy,
      ))
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function resolveDockerBrowserRuntime(
  resolved: ResolvedBrowserConfig,
  platform: NodeJS.Platform = process.platform,
): {
  hostDirectory: string;
  containerExecutablePath: string;
} {
  if (platform !== "linux") {
    throw new Error("Docker-backed browser login requires a Linux host browser runtime");
  }
  const executable = resolveBrowserExecutableForPlatform(resolved, platform);
  if (!executable) {
    throw new Error("Docker-backed browser login could not resolve the managed browser executable");
  }
  const executablePath = fs.realpathSync(executable.path);
  const stat = fs.statSync(executablePath);
  if (!stat.isFile()) {
    throw new Error(`managed browser executable is not a file: ${executablePath}`);
  }
  fs.accessSync(executablePath, fs.constants.X_OK);
  return {
    hostDirectory: path.dirname(executablePath),
    containerExecutablePath: path.posix.join(DOCKER_BROWSER_RUNTIME_DIR, path.basename(executablePath)),
  };
}

function buildDockerBrowserLoginArgs(params: {
  profile: ResolvedBrowserProfile;
  startUrl?: string;
  image: string;
  userDataDir: string;
  containerName: string;
  profileLabel: string;
  noVncPassword: string;
  runtime: ReturnType<typeof resolveDockerBrowserRuntime>;
}): string[] {
  return [
    "run",
    "-d",
    "--rm",
    "--name",
    params.containerName,
    "--label",
    params.profileLabel,
    "-e",
    "PLAYER_ONE_BROWSER_HEADLESS=0",
    "-e",
    "PLAYER_ONE_BROWSER_ENABLE_NOVNC=1",
    "-e",
    "PLAYER_ONE_BROWSER_NO_SANDBOX=1",
    "-e",
    "PLAYER_ONE_BROWSER_HOME=/home/sandbox",
    "-e",
    "PLAYER_ONE_BROWSER_CDP_PORT=9222",
    "-e",
    `PLAYER_ONE_BROWSER_EXECUTABLE_PATH=${params.runtime.containerExecutablePath}`,
    "-e",
    `${NOVNC_PASSWORD_ENV_KEY}=${params.noVncPassword}`,
    "-e",
    `PLAYER_ONE_BROWSER_START_URL=${params.startUrl || "about:blank"}`,
    "-e",
    `PLAYER_ONE_BROWSER_SCREEN_WIDTH=${LOGIN_SCREEN_WIDTH}`,
    "-e",
    `PLAYER_ONE_BROWSER_SCREEN_HEIGHT=${LOGIN_SCREEN_HEIGHT}`,
    "-p",
    "127.0.0.1::6080",
    "-p",
    `127.0.0.1:${params.profile.cdpPort}:9222`,
    "-v",
    `${params.runtime.hostDirectory}:${DOCKER_BROWSER_RUNTIME_DIR}:ro`,
    "-v",
    `${params.userDataDir}:/home/sandbox/.chrome`,
    params.image,
  ];
}

async function startDockerBrowserLoginBackend(params: {
  resolved: ResolvedBrowserConfig;
  profile: ResolvedBrowserProfile;
  startUrl?: string;
  image: string;
}): Promise<BrowserLoginBackend> {
  const docker = process.env.PLAYER_ONE_BROWSER_LOGIN_DOCKER_PATH?.trim() || "docker";
  const userDataDir = resolvePlayerOneUserDataDir(params.profile.name, params.profile.userDataDir);
  fs.mkdirSync(userDataDir, { recursive: true });
  const downloadDirectoryName = randomBytes(8).toString("hex");
  const downloadDir = path.join(userDataDir, BROWSER_DOWNLOADS_DIRECTORY, downloadDirectoryName);
  const containerDownloadDir = path.posix.join(
    DOCKER_BROWSER_USER_DATA_DIR,
    BROWSER_DOWNLOADS_DIRECTORY,
    downloadDirectoryName,
  );
  const profileLabel = `player-one.browser-login.profile=${params.profile.name}`;
  const orphanedContainers = await runCommand(docker, ["ps", "-aq", "--filter", `label=${profileLabel}`]).catch(
    () => "",
  );
  for (const containerId of orphanedContainers.split(/\s+/).filter(Boolean)) {
    await runCommand(docker, ["rm", "-f", containerId]).catch(() => {});
  }
  purgeStaleChromiumProcessSingleton(userDataDir);
  prepareVisualBrowserDownloadPreferences(userDataDir, containerDownloadDir);
  const containerName = `player-one-browser-login-${randomBytes(8).toString("hex")}`;
  const noVncPassword = generateNoVncPassword(); // secret-scan-ok -- generated for this handoff only
  const runtime = resolveDockerBrowserRuntime(params.resolved);
  const args = buildDockerBrowserLoginArgs({
    profile: params.profile,
    startUrl: params.startUrl,
    image: params.image,
    userDataDir,
    containerName,
    profileLabel,
    noVncPassword,
    runtime,
  });
  const containerId = await runCommand(docker, args, 30_000);
  try {
    let noVncPort = 0;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && noVncPort === 0) {
      const output = await runCommand(docker, ["port", containerId, "6080/tcp"]).catch(() => "");
      const match = output.match(/:(\d+)\s*$/m);
      noVncPort = Number(match?.[1] ?? 0);
      if (!noVncPort) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (!noVncPort) {
      throw new Error("Docker did not publish the browser login noVNC port");
    }
    await waitForNoVncHttp(noVncPort, 15_000);
    await configureDockerBrowserDownloadFallback(docker, containerId, containerDownloadDir);
    const processOwner = await resolveDockerBrowserProcessOwner(docker, containerId, userDataDir).catch(
      () => undefined,
    );
    return {
      mode: "docker",
      noVncPort,
      noVncPassword,
      cdpUrl: params.profile.cdpUrl,
      downloadDir,
      ...(processOwner ? { processOwner } : {}),
      onAutomationAttached: async (send) => {
        await applyVisualBrowserDownloadBehavior(send, containerDownloadDir);
      },
      stop: async () => {
        await stopDockerBrowserLoginContainer(docker, containerId, runCommand, async () => {
          await requestVisualBrowserCloseByCdp({
            resolved: params.resolved,
            profile: params.profile,
          });
        });
      },
    };
  } catch (error) {
    await runCommand(docker, ["rm", "-f", containerId]).catch(() => {});
    throw error;
  }
}

async function startBrowserLoginBackend(params: {
  resolved: ResolvedBrowserConfig;
  profile: ResolvedBrowserProfile;
  startUrl?: string;
}): Promise<BrowserLoginBackend> {
  const dockerImage = process.env.PLAYER_ONE_BROWSER_LOGIN_DOCKER_IMAGE?.trim();
  if (dockerImage) {
    return await startDockerBrowserLoginBackend({
      resolved: params.resolved,
      profile: params.profile,
      startUrl: params.startUrl,
      image: dockerImage,
    });
  }
  return await startLocalBrowserLoginBackend(params);
}

export const __testing = {
  applyVisualBrowserDownloadBehavior,
  buildVisualBrowserExtraArgs,
  buildDockerBrowserLoginArgs,
  configureDockerBrowserDownloadFallback,
  prepareVisualBrowserDownloadPreferences,
  resolveDockerBrowserRuntime,
  resolveDockerBrowserProcessOwner,
  requestVisualBrowserCloseByCdp,
  stopDockerBrowserLoginContainer,
  waitForNoVncHttp,
  waitForWindowManager,
  setDepsForTest(
    overrides: Partial<{
      browserStart: typeof browserStart;
      browserStop: typeof browserStop;
      browserTabs: typeof browserTabs;
      browserOpenTab: typeof browserOpenTab;
      browserCloseTab: typeof browserCloseTab;
      browserNavigate: typeof browserNavigate;
      loadConfig: typeof loadConfig;
      notifyHandBack: typeof notifyBrowserLoginHandBack;
      notifyControlRequest: typeof notifyBrowserLoginControlRequest;
      startBackend: typeof startBrowserLoginBackend;
      startPageWatcher: typeof startVisualBrowserPageWatcher;
    }> | null,
  ) {
    browserLoginDeps.browserStart = overrides?.browserStart ?? browserStart;
    browserLoginDeps.browserStop = overrides?.browserStop ?? browserStop;
    browserLoginDeps.browserTabs = overrides?.browserTabs ?? browserTabs;
    browserLoginDeps.browserOpenTab = overrides?.browserOpenTab ?? browserOpenTab;
    browserLoginDeps.browserCloseTab = overrides?.browserCloseTab ?? browserCloseTab;
    browserLoginDeps.browserNavigate = overrides?.browserNavigate ?? browserNavigate;
    browserLoginDeps.loadConfig = overrides?.loadConfig ?? loadConfig;
    browserLoginDeps.notifyHandBack = overrides?.notifyHandBack ?? notifyBrowserLoginHandBack;
    browserLoginDeps.notifyControlRequest = overrides?.notifyControlRequest ?? notifyBrowserLoginControlRequest;
    browserLoginDeps.startBackend = overrides?.startBackend ?? startBrowserLoginBackend;
    browserLoginDeps.startPageWatcher = overrides?.startPageWatcher ?? startVisualBrowserPageWatcher;
  },
  reset: stopAllBrowserLoginSessions,
};
