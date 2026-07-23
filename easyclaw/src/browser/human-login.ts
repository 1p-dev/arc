import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { request as requestHttp, type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { generateNoVncPassword, NOVNC_PASSWORD_ENV_KEY } from "../agents/sandbox/novnc-auth.js";
import { loadConfig } from "../config/config.js";
import { killProcessTree } from "../process/kill-tree.js";
import { launchOpenClawChrome, resolveOpenClawUserDataDir, stopOpenClawChrome } from "./chrome.js";
import { purgeStaleChromiumProcessSingleton } from "./chrome.process-singleton.js";
import { browserStart, browserStop } from "./client.js";
import {
  resolveBrowserConfig,
  resolveProfile,
  type ResolvedBrowserConfig,
  type ResolvedBrowserProfile,
} from "./config.js";

const LOGIN_PATH_PREFIX = "/v1/browser-login";
const DEFAULT_LOGIN_TTL_MS = 30 * 60_000;

type BrowserLoginBackend = {
  mode: "local" | "docker";
  noVncPort: number;
  noVncPassword?: string;
  stop: () => Promise<void>;
};

type BrowserLoginSession = BrowserLoginBackend & {
  token: string;
  profile: string;
  startedAt: number;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
};

export type BrowserLoginInfo = {
  active: true;
  profile: string;
  mode: "local" | "docker";
  startedAt: string;
  expiresAt: string;
  path: string;
  url: string;
};

const sessionsByToken = new Map<string, BrowserLoginSession>();
const tokenByProfile = new Map<string, string>();
const startingByProfile = new Map<string, Promise<BrowserLoginInfo>>();

const browserLoginDeps = {
  browserStart,
  browserStop,
  loadConfig,
  startBackend: startBrowserLoginBackend,
};

function normalizeProfileName(value: string): string {
  const profile = value.trim().toLowerCase();
  if (!profile) throw new Error("browser profile is required");
  return profile;
}

function loginPath(token: string): string {
  return `${LOGIN_PATH_PREFIX}/${token}/`;
}

function resolvePublicLoginUrl(path: string): string {
  const candidates = [
    process.env.OPENCLAW_PUBLIC_URL,
    process.env.OPENCLAW_GATEWAY_PUBLIC_URL,
    process.env.OPENCLAW_GATEWAY_URL,
    process.env.EASY_GATEWAY_URL,
  ];
  for (const candidate of candidates) {
    const raw = candidate?.trim();
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "ws:") parsed.protocol = "http:";
      if (parsed.protocol === "wss:") parsed.protocol = "https:";
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      return `${parsed.origin}${path}`;
    } catch {
      // Try the next deployment URL.
    }
  }
  return path;
}

function toInfo(session: BrowserLoginSession): BrowserLoginInfo {
  const path = loginPath(session.token);
  return {
    active: true,
    profile: session.profile,
    mode: session.mode,
    startedAt: new Date(session.startedAt).toISOString(),
    expiresAt: new Date(session.expiresAt).toISOString(),
    path,
    url: resolvePublicLoginUrl(path),
  };
}

function findSessionByProfile(profile: string): BrowserLoginSession | null {
  const token = tokenByProfile.get(profile); // secret-scan-ok: ephemeral in-memory lookup
  return token ? (sessionsByToken.get(token) ?? null) : null;
}

function resolveManagedProfile(profileName: string): {
  resolved: ResolvedBrowserConfig;
  profile: ResolvedBrowserProfile;
} {
  const cfg = browserLoginDeps.loadConfig();
  const resolved = resolveBrowserConfig(cfg.browser, cfg);
  const profile = resolveProfile(resolved, profileName);
  if (!profile) throw new Error(`browser profile "${profileName}" was not found`);
  if (profile.driver !== "openclaw" || !profile.cdpIsLoopback) {
    throw new Error("human login requires a local OpenClaw-managed browser profile");
  }
  return { resolved, profile };
}

export function getBrowserLoginStatus(profileName: string): BrowserLoginInfo | null {
  const session = findSessionByProfile(normalizeProfileName(profileName));
  return session ? toInfo(session) : null;
}

export function isBrowserLoginActive(profileName: string): boolean {
  return findSessionByProfile(normalizeProfileName(profileName)) !== null;
}

export async function startBrowserLogin(params: {
  profile: string;
  startUrl?: string;
  ttlMs?: number;
}): Promise<BrowserLoginInfo> {
  const profileName = normalizeProfileName(params.profile);
  const active = findSessionByProfile(profileName);
  if (active) return toInfo(active);
  const starting = startingByProfile.get(profileName);
  if (starting) return await starting;

  const promise = (async () => {
    const { resolved, profile } = resolveManagedProfile(profileName);
    await browserLoginDeps.browserStop(undefined, { profile: profileName });
    let backend: BrowserLoginBackend | null = null;
    try {
      backend = await browserLoginDeps.startBackend({
        resolved,
        profile,
        startUrl: params.startUrl?.trim() || undefined,
      });
      const token = randomBytes(24).toString("base64url"); // secret-scan-ok: generated capability
      const startedAt = Date.now();
      const ttlMs = Math.max(
        60_000,
        Math.min(params.ttlMs ?? DEFAULT_LOGIN_TTL_MS, 2 * 60 * 60_000),
      );
      const session: BrowserLoginSession = {
        ...backend,
        token,
        profile: profileName,
        startedAt,
        expiresAt: startedAt + ttlMs,
        timer: setTimeout(() => {
          void finishBrowserLogin({ profile: profileName, resumeAutomation: true });
        }, ttlMs),
      };
      session.timer.unref?.();
      sessionsByToken.set(token, session);
      tokenByProfile.set(profileName, token);
      return toInfo(session);
    } catch (error) {
      await backend?.stop().catch(() => {});
      await browserLoginDeps.browserStart(undefined, { profile: profileName }).catch(() => {});
      throw error;
    }
  })();
  startingByProfile.set(profileName, promise);
  try {
    return await promise;
  } finally {
    startingByProfile.delete(profileName);
  }
}

export async function finishBrowserLogin(params: {
  profile: string;
  resumeAutomation?: boolean;
}): Promise<{ ok: true; profile: string; resumed: boolean }> {
  const profile = normalizeProfileName(params.profile);
  const session = findSessionByProfile(profile);
  if (!session) return { ok: true, profile, resumed: false };
  sessionsByToken.delete(session.token);
  tokenByProfile.delete(profile);
  clearTimeout(session.timer);
  await session.stop();
  const resumeAutomation = params.resumeAutomation !== false;
  if (resumeAutomation) await browserLoginDeps.browserStart(undefined, { profile });
  return { ok: true, profile, resumed: resumeAutomation };
}

export async function stopAllBrowserLoginSessions(): Promise<void> {
  const sessions = [...sessionsByToken.values()];
  sessionsByToken.clear();
  tokenByProfile.clear();
  for (const session of sessions) {
    clearTimeout(session.timer);
    await session.stop().catch(() => {});
  }
}

function parseLoginRequest(urlValue: string | undefined): {
  session: BrowserLoginSession | null;
  suffix: string;
  search: string;
} | null {
  const url = new URL(urlValue ?? "/", "http://localhost");
  const match = url.pathname.match(/^\/v1\/browser-login\/([A-Za-z0-9_-]+)(\/.*)?$/);
  if (!match) return null;
  const session = sessionsByToken.get(match[1] ?? "") ?? null;
  return { session, suffix: match[2] || "/", search: url.search };
}

export function handleBrowserLoginHttpRequest(req: IncomingMessage, res: ServerResponse): boolean {
  const parsed = parseLoginRequest(req.url);
  if (!parsed) return false;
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

  const upstream = requestHttp({
    host: "127.0.0.1",
    port: parsed.session.noVncPort,
    method: req.method,
    path: `${parsed.suffix}${parsed.search}`,
    headers: { ...req.headers, host: `127.0.0.1:${parsed.session.noVncPort}` },
  });
  upstream.on("response", (upstreamResponse) => {
    res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
    upstreamResponse.pipe(res);
  });
  upstream.on("error", () => {
    if (!res.headersSent) res.statusCode = 502;
    res.end("Browser login unavailable");
  });
  req.pipe(upstream);
  return true;
}

function writeUpgradeFailure(socket: Duplex, status: "404 Not Found" | "502 Bad Gateway"): void {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

export function handleBrowserLoginUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): boolean {
  const parsed = parseLoginRequest(req.url);
  if (!parsed) return false;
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
    if (head.length > 0) upstream.write(head);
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
    if (ready) return;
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
        if (settled) return;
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
    if (ready) return;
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

async function startXvfb(): Promise<{ child: ChildProcess; display: string }> {
  try {
    fs.mkdirSync("/tmp/.X11-unix", { recursive: true, mode: 0o1777 });
    fs.chmodSync("/tmp/.X11-unix", 0o1777);
  } catch {
    // Existing system-owned X11 socket directories are already usable.
  }
  const executable = process.env.EASY_XVFB_PATH?.trim() || "Xvfb";
  const child = spawn(
    executable,
    ["-displayfd", "1", "-screen", "0", "1440x900x24", "-nolisten", "tcp"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  return await new Promise((resolve, reject) => {
    let settled = false;
    let output = "";
    let stderr = "";
    const timer = setTimeout(() => finish(new Error("Xvfb did not allocate a display")), 5_000);
    const finish = (error?: Error, display?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        stopChild(child);
        reject(error);
      } else {
        resolve({ child, display: `:${display}` });
      }
    };
    child.stderr?.on("data", (chunk) => (stderr += String(chunk)));
    child.stdout?.on("data", (chunk) => {
      output += String(chunk);
      const match = output.match(/^(\d+)\s*$/m);
      if (match?.[1]) finish(undefined, match[1]);
    });
    child.once("error", (error) => finish(error));
    child.once("exit", (code) => finish(new Error(`Xvfb exited (${code}): ${stderr.trim()}`)));
  });
}

function spawnService(command: string, args: string[]): ChildProcess {
  return spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
}

async function startLocalBrowserLoginBackend(params: {
  resolved: ResolvedBrowserConfig;
  profile: ResolvedBrowserProfile;
  startUrl?: string;
}): Promise<BrowserLoginBackend> {
  const xvfb = await startXvfb();
  let chrome: Awaited<ReturnType<typeof launchOpenClawChrome>> | null = null;
  let x11vnc: ChildProcess | null = null;
  let websockify: ChildProcess | null = null;
  try {
    chrome = await launchOpenClawChrome({ ...params.resolved, headless: false }, params.profile, {
      env: { DISPLAY: xvfb.display },
      initialUrl: params.startUrl,
    });
    const vncPort = await allocateLoopbackPort();
    const noVncPort = await allocateLoopbackPort();
    x11vnc = spawnService(process.env.EASY_X11VNC_PATH?.trim() || "x11vnc", [
      "-display",
      xvfb.display,
      "-localhost",
      "-forever",
      "-shared",
      "-nopw",
      "-rfbport",
      String(vncPort),
    ]);
    await waitForPort(vncPort);
    websockify = spawnService(process.env.EASY_WEBSOCKIFY_PATH?.trim() || "websockify", [
      `--web=${process.env.EASY_NOVNC_WEB_ROOT?.trim() || "/usr/share/novnc"}`,
      `127.0.0.1:${noVncPort}`,
      `127.0.0.1:${vncPort}`,
    ]);
    await waitForNoVncHttp(noVncPort);
    return {
      mode: "local",
      noVncPort,
      stop: async () => {
        stopChild(websockify);
        stopChild(x11vnc);
        if (chrome) await stopOpenClawChrome(chrome).catch(() => stopChild(chrome?.proc));
        stopChild(xvfb.child);
      },
    };
  } catch (error) {
    stopChild(websockify);
    stopChild(x11vnc);
    if (chrome) await stopOpenClawChrome(chrome).catch(() => stopChild(chrome?.proc));
    stopChild(xvfb.child);
    throw error;
  }
}

async function runCommand(command: string, args: string[], timeoutMs = 20_000): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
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
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`${command} exited ${code}: ${stderr.trim()}`));
    });
  });
}

async function startDockerBrowserLoginBackend(params: {
  profile: ResolvedBrowserProfile;
  startUrl?: string;
  image: string;
}): Promise<BrowserLoginBackend> {
  const docker = process.env.EASY_BROWSER_LOGIN_DOCKER_PATH?.trim() || "docker";
  const userDataDir = resolveOpenClawUserDataDir(params.profile.name);
  fs.mkdirSync(userDataDir, { recursive: true });
  const profileLabel = `easy.browser-login.profile=${params.profile.name}`;
  const orphanedContainers = await runCommand(docker, [
    "ps",
    "-aq",
    "--filter",
    `label=${profileLabel}`,
  ]).catch(() => "");
  for (const containerId of orphanedContainers.split(/\s+/).filter(Boolean)) {
    await runCommand(docker, ["rm", "-f", containerId]).catch(() => {});
  }
  purgeStaleChromiumProcessSingleton(userDataDir);
  const containerName = `easy-browser-login-${randomBytes(8).toString("hex")}`;
  const noVncPassword = generateNoVncPassword(); // secret-scan-ok -- generated for this handoff only
  const args = [
    "run",
    "-d",
    "--rm",
    "--name",
    containerName,
    "--label",
    profileLabel,
    "-e",
    "OPENCLAW_BROWSER_HEADLESS=0",
    "-e",
    "OPENCLAW_BROWSER_ENABLE_NOVNC=1",
    "-e",
    "OPENCLAW_BROWSER_NO_SANDBOX=1",
    "-e",
    "OPENCLAW_BROWSER_HOME=/home/sandbox",
    "-e",
    `${NOVNC_PASSWORD_ENV_KEY}=${noVncPassword}`,
    "-e",
    `OPENCLAW_BROWSER_START_URL=${params.startUrl || "about:blank"}`,
    "-p",
    "127.0.0.1::6080",
    "-v",
    `${userDataDir}:/home/sandbox/.chrome`,
    params.image,
  ];
  const containerId = await runCommand(docker, args, 30_000);
  try {
    let noVncPort = 0;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && noVncPort === 0) {
      const output = await runCommand(docker, ["port", containerId, "6080/tcp"]).catch(() => "");
      const match = output.match(/:(\d+)\s*$/m);
      noVncPort = Number(match?.[1] ?? 0);
      if (!noVncPort) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!noVncPort) throw new Error("Docker did not publish the browser login noVNC port");
    await waitForNoVncHttp(noVncPort, 15_000);
    return {
      mode: "docker",
      noVncPort,
      noVncPassword,
      stop: async () => {
        await runCommand(docker, ["rm", "-f", containerId]).catch(() => {});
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
  const dockerImage = process.env.EASY_BROWSER_LOGIN_DOCKER_IMAGE?.trim();
  if (dockerImage) {
    return await startDockerBrowserLoginBackend({
      profile: params.profile,
      startUrl: params.startUrl,
      image: dockerImage,
    });
  }
  return await startLocalBrowserLoginBackend(params);
}

export const __testing = {
  waitForNoVncHttp,
  setDepsForTest(
    overrides: Partial<{
      browserStart: typeof browserStart;
      browserStop: typeof browserStop;
      loadConfig: typeof loadConfig;
      startBackend: typeof startBrowserLoginBackend;
    }> | null,
  ) {
    browserLoginDeps.browserStart = overrides?.browserStart ?? browserStart;
    browserLoginDeps.browserStop = overrides?.browserStop ?? browserStop;
    browserLoginDeps.loadConfig = overrides?.loadConfig ?? loadConfig;
    browserLoginDeps.startBackend = overrides?.startBackend ?? startBrowserLoginBackend;
  },
  reset: stopAllBrowserLoginSessions,
};
