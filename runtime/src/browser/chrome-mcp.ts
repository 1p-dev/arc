import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolvePlayerOneManagedBrowserRoots } from "../canon/paths.js";
import { createManagedTempDir } from "../infra/managed-temp.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { CHROME_MCP_ATTACH_READY_WINDOW_MS } from "./cdp-timeouts.js";
import { isInsideManagedBrowserRoots, terminateOwnedBrowserProcesses } from "./chrome-mcp-orphans.js";
import type { ChromeMcpSnapshotNode } from "./chrome-mcp.snapshot.js";
import type { BrowserTab } from "./client.js";
import { BrowserProfileUnavailableError, BrowserTabNotFoundError, describeTabNotFound } from "./errors.js";
import { normalizePressKey } from "./key-names.js";

type ChromeMcpStructuredPage = {
  id: number;
  url?: string;
  selected?: boolean;
};

type ChromeMcpToolResult = {
  structuredContent?: Record<string, unknown>;
  content?: Array<Record<string, unknown>>;
  isError?: boolean;
};

type ChromeMcpSessionHandle = {
  client: Client;
  transport: StdioClientTransport;
  ready: Promise<void>;
};

type ChromeMcpSession = ChromeMcpSessionHandle & {
  profile: string;
  userDataDir?: string;
  createdAtMs: number;
  lastUsedAtMs: number;
  activeCalls: number;
};

type ChromeMcpSessionFactory = (profileName: string, userDataDir?: string) => Promise<ChromeMcpSessionHandle>;

type PendingChromeMcpSession = {
  profile: string;
  userDataDir?: string;
  cancelled: boolean;
  promise: Promise<ChromeMcpSession>;
};

export type ChromeMcpSessionInfo = {
  profile: string;
  userDataDir?: string;
  transportPid: number | null;
  createdAtMs: number;
  lastUsedAtMs: number;
  ageMs: number;
  idleMs: number;
  ready: boolean;
  activeCalls: number;
};

export type CloseChromeMcpSessionResult = {
  closed: boolean;
  skippedReason?: "not-found" | "activity-changed" | "active";
  ownershipProved: boolean;
  terminatedPids: number[];
  remainingPids: number[];
};

export type CloseChromeMcpSessionOptions = {
  expectedLastUsedAtMs?: number;
  requireInactive?: boolean;
};

const DEFAULT_CHROME_MCP_COMMAND = "npx";
const DEFAULT_CHROME_MCP_ARGS = [
  "-y",
  "chrome-devtools-mcp@latest",
  "--autoConnect",
  // Direct chrome-devtools-mcp launches do not enable structuredContent by default.
  "--experimentalStructuredContent",
  "--experimental-page-id-routing",
];

/**
 * Browser actions and agent tools can be emitted into separate runtime chunks.
 * Keep their MCP registry process-wide so actions, inventory, the sweeper and
 * shutdown all operate on the same sessions whichever chunk called them.
 */
const CHROME_MCP_SESSION_STATE_KEY = Symbol.for("player-one.chromeMcpSessionState");
const chromeMcpState = resolveGlobalSingleton(CHROME_MCP_SESSION_STATE_KEY, () => ({
  sessions: new Map<string, ChromeMcpSession>(),
  pendingSessions: new Map<string, PendingChromeMcpSession>(),
  closingSessions: new Map<string, Promise<CloseChromeMcpSessionResult>>(),
  readySessions: new Set<string>(),
  failedSessions: new Map<string, { error: Error; retryAfterMs: number }>(),
  sessionFactory: null as ChromeMcpSessionFactory | null,
  sessionsAccepting: true,
}));
const sessions = chromeMcpState.sessions;
const pendingSessions = chromeMcpState.pendingSessions;
const closingSessions = chromeMcpState.closingSessions;
const readySessions = chromeMcpState.readySessions;
const failedSessions = chromeMcpState.failedSessions;
const log = createSubsystemLogger("browser").child("chrome-mcp");

export const CHROME_MCP_FAILURE_RETRY_DELAY_MS = 2000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asPages(value: unknown): ChromeMcpStructuredPage[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: ChromeMcpStructuredPage[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (!record || typeof record.id !== "number") {
      continue;
    }
    out.push({
      id: record.id,
      url: typeof record.url === "string" ? record.url : undefined,
      selected: record.selected === true,
    });
  }
  return out;
}

function parsePageId(targetId: string): number {
  const parsed = Number.parseInt(targetId.trim(), 10);
  if (!Number.isFinite(parsed)) {
    // No page list to hand here; the route's own tab resolution lists them.
    throw new BrowserTabNotFoundError(
      `tab not found: "${targetId}" is not a tab id of this browser, whose tabs are numbered. ` +
        "List them (action tabs) and pass one of those ids.",
    );
  }
  return parsed;
}

function toBrowserTabs(pages: ChromeMcpStructuredPage[]): BrowserTab[] {
  return pages.map((page) => ({
    targetId: String(page.id),
    title: "",
    url: page.url ?? "",
    type: "page",
  }));
}

function extractStructuredContent(result: ChromeMcpToolResult): Record<string, unknown> {
  return asRecord(result.structuredContent) ?? {};
}

function extractTextContent(result: ChromeMcpToolResult): string[] {
  const content = Array.isArray(result.content) ? result.content : [];
  return content
    .map((entry) => {
      const record = asRecord(entry);
      return record && typeof record.text === "string" ? record.text : "";
    })
    .filter(Boolean);
}

function extractTextPages(result: ChromeMcpToolResult): ChromeMcpStructuredPage[] {
  const pages: ChromeMcpStructuredPage[] = [];
  for (const block of extractTextContent(result)) {
    for (const line of block.split(/\r?\n/)) {
      const match = line.match(/^\s*(\d+):\s+(.+?)(?:\s+\[(selected)\])?\s*$/i);
      if (!match) {
        continue;
      }
      pages.push({
        id: Number.parseInt(match[1] ?? "", 10),
        url: match[2]?.trim() || undefined,
        selected: Boolean(match[3]),
      });
    }
  }
  return pages;
}

function extractStructuredPages(result: ChromeMcpToolResult): ChromeMcpStructuredPage[] {
  const structured = asPages(extractStructuredContent(result).pages);
  return structured.length > 0 ? structured : extractTextPages(result);
}

function extractSnapshot(result: ChromeMcpToolResult): ChromeMcpSnapshotNode {
  const structured = extractStructuredContent(result);
  const snapshot = asRecord(structured.snapshot);
  if (!snapshot) {
    throw new Error("Chrome MCP snapshot response was missing structured snapshot data.");
  }
  return snapshot as unknown as ChromeMcpSnapshotNode;
}

function extractJsonBlock(text: string): unknown {
  const match = text.match(/```json\s*([\s\S]*?)\s*```/i);
  const raw = match?.[1]?.trim() || text.trim();
  return raw ? JSON.parse(raw) : null;
}

function extractMessageText(result: ChromeMcpToolResult): string {
  const message = extractStructuredContent(result).message;
  if (typeof message === "string" && message.trim()) {
    return message;
  }
  const blocks = extractTextContent(result);
  return blocks.find((block) => block.trim()) ?? "";
}

function extractToolErrorMessage(result: ChromeMcpToolResult, name: string): string {
  const message = extractMessageText(result).trim();
  return message || `Chrome MCP tool "${name}" failed.`;
}

function extractJsonMessage(result: ChromeMcpToolResult): unknown {
  const candidates = [extractMessageText(result), ...extractTextContent(result)].filter((text) => text.trim());
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return extractJsonBlock(candidate);
    } catch (err) {
      lastError = err;
    }
  }
  if (lastError) {
    throw lastError;
  }
  return null;
}

function normalizeChromeMcpUserDataDir(userDataDir?: string): string | undefined {
  const trimmed = userDataDir?.trim();
  return trimmed ? trimmed : undefined;
}

function buildChromeMcpSessionCacheKey(profileName: string, userDataDir?: string): string {
  return JSON.stringify([profileName, normalizeChromeMcpUserDataDir(userDataDir) ?? ""]);
}

function cacheKeyMatchesProfileName(cacheKey: string, profileName: string): boolean {
  try {
    const parsed = JSON.parse(cacheKey);
    return Array.isArray(parsed) && parsed[0] === profileName;
  } catch {
    return false;
  }
}

function emptyCloseResult(skippedReason: CloseChromeMcpSessionResult["skippedReason"]): CloseChromeMcpSessionResult {
  return {
    closed: false,
    skippedReason,
    ownershipProved: false,
    terminatedPids: [],
    remainingPids: [],
  };
}

function assertChromeMcpSessionsAccepting(): void {
  if (!chromeMcpState.sessionsAccepting) {
    throw new BrowserProfileUnavailableError(
      "Chrome MCP browser sessions are unavailable while the browser runtime is stopping.",
    );
  }
}

async function closeChromeMcpSessionHandle(session: ChromeMcpSession): Promise<CloseChromeMcpSessionResult> {
  await session.client.close().catch(() => {});
  const userDataDir = session.userDataDir;
  const managedRoots = resolvePlayerOneManagedBrowserRoots();
  if (!userDataDir || !isInsideManagedBrowserRoots(managedRoots, userDataDir)) {
    return {
      closed: true,
      ownershipProved: false,
      terminatedPids: [],
      remainingPids: [],
    };
  }

  try {
    const result = await terminateOwnedBrowserProcesses({
      managedRoots,
      includeUserDataDirs: [userDataDir],
    });
    if (result.remaining.length > 0) {
      log.warn(
        `verified close for profile "${session.profile}" left ownership-proved browser pids running: ${result.remaining.join(", ")}`,
      );
    }
    return {
      closed: true,
      ownershipProved: true,
      terminatedPids: result.terminated,
      remainingPids: result.remaining,
    };
  } catch (err) {
    log.warn(`verified close for profile "${session.profile}" failed: ${String(err)}`);
    return {
      closed: true,
      ownershipProved: false,
      terminatedPids: [],
      remainingPids: [],
    };
  }
}

async function withChromeMcpSessionClose(
  cacheKey: string,
  task: () => Promise<CloseChromeMcpSessionResult>,
): Promise<CloseChromeMcpSessionResult> {
  while (true) {
    const existing = closingSessions.get(cacheKey);
    if (!existing) {
      break;
    }
    await existing.catch(() => {});
  }

  const closing = task();
  closingSessions.set(cacheKey, closing);
  try {
    return await closing;
  } finally {
    if (closingSessions.get(cacheKey) === closing) {
      closingSessions.delete(cacheKey);
    }
  }
}

async function closeChromeMcpSessionByKey(
  cacheKey: string,
  options?: CloseChromeMcpSessionOptions & { expectedSession?: ChromeMcpSession },
): Promise<CloseChromeMcpSessionResult> {
  return await withChromeMcpSessionClose(cacheKey, async () => {
    const pending = pendingSessions.get(cacheKey);
    if (pending) {
      pending.cancelled = true;
      pendingSessions.delete(cacheKey);
      readySessions.delete(cacheKey);
      failedSessions.delete(cacheKey);
      try {
        const created = await pending.promise;
        return await closeChromeMcpSessionHandle(created);
      } catch {
        return {
          closed: true,
          ownershipProved: Boolean(
            pending.userDataDir &&
            isInsideManagedBrowserRoots(resolvePlayerOneManagedBrowserRoots(), pending.userDataDir),
          ),
          terminatedPids: [],
          remainingPids: [],
        };
      }
    }

    const session = sessions.get(cacheKey);
    if (!session) {
      return emptyCloseResult("not-found");
    }
    if (options?.expectedSession && options.expectedSession !== session) {
      return emptyCloseResult("activity-changed");
    }
    if (options?.expectedLastUsedAtMs !== undefined && options.expectedLastUsedAtMs !== session.lastUsedAtMs) {
      return emptyCloseResult("activity-changed");
    }
    if (options?.requireInactive && session.activeCalls > 0) {
      return emptyCloseResult("active");
    }

    sessions.delete(cacheKey);
    readySessions.delete(cacheKey);
    failedSessions.delete(cacheKey);
    return await closeChromeMcpSessionHandle(session);
  });
}

async function closeChromeMcpSessionsForProfile(profileName: string, keepKey?: string): Promise<boolean> {
  let closed = false;

  for (const key of Array.from(failedSessions.keys())) {
    if (key !== keepKey && cacheKeyMatchesProfileName(key, profileName)) {
      failedSessions.delete(key);
    }
  }

  const keys = new Set([...pendingSessions.keys(), ...sessions.keys()]);
  for (const key of keys) {
    if (key !== keepKey && cacheKeyMatchesProfileName(key, profileName)) {
      const result = await closeChromeMcpSessionByKey(key);
      closed = result.closed || closed;
    }
  }

  return closed;
}

export function buildChromeMcpArgs(userDataDir?: string): string[] {
  const normalizedUserDataDir = normalizeChromeMcpUserDataDir(userDataDir);
  return normalizedUserDataDir
    ? [...DEFAULT_CHROME_MCP_ARGS, "--userDataDir", normalizedUserDataDir]
    : [...DEFAULT_CHROME_MCP_ARGS];
}

async function createRealSession(profileName: string, userDataDir?: string): Promise<ChromeMcpSessionHandle> {
  const mcp = await import("../agents/mcp-client.runtime.js");
  const transport = new mcp.StdioClientTransport({
    command: DEFAULT_CHROME_MCP_COMMAND,
    args: buildChromeMcpArgs(userDataDir),
    stderr: "pipe",
  });
  const client = new mcp.Client(
    {
      name: "player-one-browser",
      version: "0.0.0",
    },
    {},
  );

  const ready = (async () => {
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      if (!tools.tools.some((tool) => tool.name === "list_pages")) {
        throw new Error("Chrome MCP server did not expose the expected navigation tools.");
      }
    } catch (err) {
      const targetLabel = userDataDir
        ? `the configured Chromium user data dir (${userDataDir})`
        : "Google Chrome's default profile";
      throw new BrowserProfileUnavailableError(
        `Chrome MCP existing-session attach failed for profile "${profileName}". ` +
          `Make sure ${targetLabel} is running locally with remote debugging enabled. ` +
          `Details: ${String(err)}`,
      );
    }
  })();

  return {
    client,
    transport,
    ready,
  };
}

async function getSession(profileName: string, userDataDir?: string): Promise<ChromeMcpSession> {
  const cacheKey = buildChromeMcpSessionCacheKey(profileName, userDataDir);
  while (true) {
    assertChromeMcpSessionsAccepting();
    const existingClose = closingSessions.get(cacheKey);
    if (existingClose) {
      await existingClose.catch(() => {});
      continue;
    }
    await closeChromeMcpSessionsForProfile(profileName, cacheKey);
    assertChromeMcpSessionsAccepting();
    const closeStartedDuringReconciliation = closingSessions.get(cacheKey);
    if (closeStartedDuringReconciliation) {
      await closeStartedDuringReconciliation.catch(() => {});
      continue;
    }
    break;
  }

  let session = sessions.get(cacheKey);
  if (session && session.transport.pid === null) {
    await closeChromeMcpSessionByKey(cacheKey, { expectedSession: session });
    session = undefined;
  }
  if (!session) {
    const previousFailure = failedSessions.get(cacheKey);
    if (previousFailure) {
      if (previousFailure.retryAfterMs > Date.now()) {
        throw previousFailure.error;
      }
      failedSessions.delete(cacheKey);
    }
    let pendingEntry = pendingSessions.get(cacheKey);
    if (!pendingEntry) {
      const normalizedUserDataDir = normalizeChromeMcpUserDataDir(userDataDir);
      pendingEntry = {
        profile: profileName,
        userDataDir: normalizedUserDataDir,
        cancelled: false,
        promise: (async () => {
          const handle = await (chromeMcpState.sessionFactory ?? createRealSession)(profileName, normalizedUserDataDir);
          const nowMs = Date.now();
          return {
            ...handle,
            profile: profileName,
            userDataDir: normalizedUserDataDir,
            createdAtMs: nowMs,
            lastUsedAtMs: nowMs,
            activeCalls: 0,
          };
        })(),
      };
      pendingSessions.set(cacheKey, pendingEntry);
    }
    try {
      session = await pendingEntry.promise;
      if (pendingEntry.cancelled) {
        throw new BrowserProfileUnavailableError(
          `Chrome MCP session for profile "${profileName}" was closed while attaching.`,
        );
      }
      sessions.set(cacheKey, session);
    } catch (err) {
      const failure = err instanceof Error ? err : new BrowserProfileUnavailableError(String(err));
      if (pendingEntry.cancelled) {
        throw failure;
      }
      failedSessions.set(cacheKey, {
        error: failure,
        retryAfterMs: Date.now() + CHROME_MCP_FAILURE_RETRY_DELAY_MS,
      });
      throw failure;
    } finally {
      if (pendingSessions.get(cacheKey) === pendingEntry) {
        pendingSessions.delete(cacheKey);
      }
    }
  }
  try {
    let timeout: NodeJS.Timeout | undefined;
    await Promise.race([
      session.ready,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(
            new BrowserProfileUnavailableError(
              `Chrome MCP existing-session attach for profile "${profileName}" timed out after ${CHROME_MCP_ATTACH_READY_WINDOW_MS}ms.`,
            ),
          );
        }, CHROME_MCP_ATTACH_READY_WINDOW_MS);
      }),
    ]).finally(() => {
      if (timeout) {
        clearTimeout(timeout);
      }
    });
    if (sessions.get(cacheKey) === session) {
      readySessions.add(cacheKey);
      failedSessions.delete(cacheKey);
    }
    return session;
  } catch (err) {
    await closeChromeMcpSessionByKey(cacheKey, { expectedSession: session });
    const failure = err instanceof Error ? err : new BrowserProfileUnavailableError(String(err));
    failedSessions.set(cacheKey, {
      error: failure,
      retryAfterMs: Date.now() + CHROME_MCP_FAILURE_RETRY_DELAY_MS,
    });
    throw failure;
  }
}

async function acquireChromeMcpSession(profileName: string, userDataDir?: string): Promise<ChromeMcpSession> {
  const cacheKey = buildChromeMcpSessionCacheKey(profileName, userDataDir);
  while (true) {
    const session = await getSession(profileName, userDataDir);
    session.activeCalls += 1;
    if (chromeMcpState.sessionsAccepting && sessions.get(cacheKey) === session && !closingSessions.has(cacheKey)) {
      return session;
    }
    session.activeCalls = Math.max(0, session.activeCalls - 1);
    await closingSessions.get(cacheKey)?.catch(() => {});
  }
}

async function callTool(
  profileName: string,
  userDataDir: string | undefined,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ChromeMcpToolResult> {
  const cacheKey = buildChromeMcpSessionCacheKey(profileName, userDataDir);
  const session = await acquireChromeMcpSession(profileName, userDataDir);
  try {
    let result: ChromeMcpToolResult;
    try {
      result = (await session.client.callTool({
        name,
        arguments: args,
      })) as ChromeMcpToolResult;
    } catch (err) {
      // Transport errors invalidate both the MCP server and its owned browser.
      await closeChromeMcpSessionByKey(cacheKey, { expectedSession: session });
      throw err;
    }
    // Tool-level errors do not indicate a broken connection.
    if (result.isError) {
      throw new Error(extractToolErrorMessage(result, name));
    }
    return result;
  } finally {
    session.lastUsedAtMs = Math.max(Date.now(), session.lastUsedAtMs + 1);
    session.activeCalls = Math.max(0, session.activeCalls - 1);
  }
}

async function withTempFile<T>(fn: (filePath: string) => Promise<T>): Promise<T> {
  const dir = await createManagedTempDir("chrome-mcp");
  const filePath = path.join(dir, randomUUID());
  try {
    return await fn(filePath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function findPageById(
  profileName: string,
  pageId: number,
  userDataDir?: string,
): Promise<ChromeMcpStructuredPage> {
  const pages = await listChromeMcpPages(profileName, userDataDir);
  const page = pages.find((entry) => entry.id === pageId);
  if (!page) {
    throw new BrowserTabNotFoundError(describeTabNotFound({ targetId: String(pageId), tabs: toBrowserTabs(pages) }));
  }
  return page;
}

export async function ensureChromeMcpAvailable(profileName: string, userDataDir?: string): Promise<void> {
  await getSession(profileName, userDataDir);
}

export function getChromeMcpPid(profileName: string): number | null {
  for (const [key, session] of sessions.entries()) {
    if (cacheKeyMatchesProfileName(key, profileName)) {
      return session.transport.pid ?? null;
    }
  }
  return null;
}

export function isChromeMcpSessionReady(profileName: string, userDataDir?: string): boolean {
  const cacheKey = buildChromeMcpSessionCacheKey(profileName, userDataDir);
  const session = sessions.get(cacheKey);
  return Boolean(session && session.transport.pid !== null && readySessions.has(cacheKey));
}

export function listChromeMcpSessions(nowMs = Date.now()): ChromeMcpSessionInfo[] {
  return Array.from(sessions.entries(), ([cacheKey, session]) => ({
    profile: session.profile,
    userDataDir: session.userDataDir,
    transportPid: typeof session.transport.pid === "number" && session.transport.pid > 0 ? session.transport.pid : null,
    createdAtMs: session.createdAtMs,
    lastUsedAtMs: session.lastUsedAtMs,
    ageMs: Math.max(0, nowMs - session.createdAtMs),
    idleMs: Math.max(0, nowMs - session.lastUsedAtMs),
    ready: readySessions.has(cacheKey) && session.transport.pid !== null,
    activeCalls: session.activeCalls,
  }));
}

export async function closeChromeMcpSessionVerified(
  profileName: string,
  userDataDir?: string,
  options?: CloseChromeMcpSessionOptions,
): Promise<CloseChromeMcpSessionResult> {
  return await closeChromeMcpSessionByKey(buildChromeMcpSessionCacheKey(profileName, userDataDir), options);
}

export async function closeChromeMcpSession(profileName: string): Promise<boolean> {
  return await closeChromeMcpSessionsForProfile(profileName);
}

/**
 * The live sessions' footprint, for the boot-time orphan reaper. On an
 * in-process runtime restart this module (and its running MCP servers) survives
 * while the browser runtime state is rebuilt, so "running at boot" does not
 * imply orphaned. The transport pid covers the MCP server itself; the
 * user-data dir covers its Chromium children, which share that directory but
 * not that pid.
 */
export function listLiveChromeMcpFootprint(): { pids: number[]; userDataDirs: string[] } {
  const pids: number[] = [];
  const userDataDirs: string[] = [];
  for (const session of sessions.values()) {
    if (typeof session.transport.pid === "number" && session.transport.pid > 0) {
      pids.push(session.transport.pid);
      if (session.userDataDir) {
        userDataDirs.push(session.userDataDir);
      }
    }
  }
  for (const pending of pendingSessions.values()) {
    if (!pending.cancelled && pending.userDataDir) {
      userDataDirs.push(pending.userDataDir);
    }
  }
  return { pids: [...new Set(pids)], userDataDirs: [...new Set(userDataDirs)] };
}

export function resumeChromeMcpSessions(): void {
  chromeMcpState.sessionsAccepting = true;
}

export async function stopAllChromeMcpSessions(options?: { preventNew?: boolean }): Promise<void> {
  if (options?.preventNew) {
    chromeMcpState.sessionsAccepting = false;
  }
  while (true) {
    const keys = new Set([...pendingSessions.keys(), ...sessions.keys()]);
    const activeClosings = [...closingSessions.values()];
    if (keys.size === 0 && activeClosings.length === 0) {
      break;
    }
    for (const key of keys) {
      await closeChromeMcpSessionByKey(key).catch(() => {});
    }
    await Promise.allSettled(activeClosings);
  }
  failedSessions.clear();
}

export async function listChromeMcpPages(
  profileName: string,
  userDataDir?: string,
): Promise<ChromeMcpStructuredPage[]> {
  const result = await callTool(profileName, userDataDir, "list_pages");
  return extractStructuredPages(result);
}

export async function listChromeMcpTabs(profileName: string, userDataDir?: string): Promise<BrowserTab[]> {
  return toBrowserTabs(await listChromeMcpPages(profileName, userDataDir));
}

export async function openChromeMcpTab(profileName: string, url: string, userDataDir?: string): Promise<BrowserTab> {
  const result = await callTool(profileName, userDataDir, "new_page", { url });
  const pages = extractStructuredPages(result);
  const chosen = pages.find((page) => page.selected) ?? pages.at(-1);
  if (!chosen) {
    throw new Error("Chrome MCP did not return the created page.");
  }
  return {
    targetId: String(chosen.id),
    title: "",
    url: chosen.url ?? url,
    type: "page",
  };
}

export async function focusChromeMcpTab(profileName: string, targetId: string, userDataDir?: string): Promise<void> {
  await callTool(profileName, userDataDir, "select_page", {
    pageId: parsePageId(targetId),
    bringToFront: true,
  });
}

export async function closeChromeMcpTab(profileName: string, targetId: string, userDataDir?: string): Promise<void> {
  await callTool(profileName, userDataDir, "close_page", { pageId: parsePageId(targetId) });
}

export async function navigateChromeMcpPage(params: {
  profileName: string;
  userDataDir?: string;
  targetId: string;
  url: string;
  timeoutMs?: number;
}): Promise<{ url: string }> {
  await callTool(params.profileName, params.userDataDir, "navigate_page", {
    pageId: parsePageId(params.targetId),
    type: "url",
    url: params.url,
    ...(typeof params.timeoutMs === "number" ? { timeout: params.timeoutMs } : {}),
  });
  const page = await findPageById(params.profileName, parsePageId(params.targetId), params.userDataDir);
  return { url: page.url ?? params.url };
}

export async function takeChromeMcpSnapshot(params: {
  profileName: string;
  userDataDir?: string;
  targetId: string;
}): Promise<ChromeMcpSnapshotNode> {
  const result = await callTool(params.profileName, params.userDataDir, "take_snapshot", {
    pageId: parsePageId(params.targetId),
  });
  return extractSnapshot(result);
}

export async function takeChromeMcpScreenshot(params: {
  profileName: string;
  userDataDir?: string;
  targetId: string;
  uid?: string;
  fullPage?: boolean;
  format?: "png" | "jpeg";
}): Promise<Buffer> {
  return await withTempFile(async (filePath) => {
    await callTool(params.profileName, params.userDataDir, "take_screenshot", {
      pageId: parsePageId(params.targetId),
      filePath,
      format: params.format ?? "png",
      ...(params.uid ? { uid: params.uid } : {}),
      ...(params.fullPage ? { fullPage: true } : {}),
    });
    return await fs.readFile(filePath);
  });
}

export async function clickChromeMcpElement(params: {
  profileName: string;
  userDataDir?: string;
  targetId: string;
  uid: string;
  doubleClick?: boolean;
}): Promise<void> {
  await callTool(params.profileName, params.userDataDir, "click", {
    pageId: parsePageId(params.targetId),
    uid: params.uid,
    ...(params.doubleClick ? { dblClick: true } : {}),
  });
}

export async function fillChromeMcpElement(params: {
  profileName: string;
  userDataDir?: string;
  targetId: string;
  uid: string;
  value: string;
}): Promise<void> {
  await callTool(params.profileName, params.userDataDir, "fill", {
    pageId: parsePageId(params.targetId),
    uid: params.uid,
    value: params.value,
  });
}

export async function fillChromeMcpForm(params: {
  profileName: string;
  userDataDir?: string;
  targetId: string;
  elements: Array<{ uid: string; value: string }>;
}): Promise<void> {
  await callTool(params.profileName, params.userDataDir, "fill_form", {
    pageId: parsePageId(params.targetId),
    elements: params.elements,
  });
}

export async function hoverChromeMcpElement(params: {
  profileName: string;
  userDataDir?: string;
  targetId: string;
  uid: string;
}): Promise<void> {
  await callTool(params.profileName, params.userDataDir, "hover", {
    pageId: parsePageId(params.targetId),
    uid: params.uid,
  });
}

export async function dragChromeMcpElement(params: {
  profileName: string;
  userDataDir?: string;
  targetId: string;
  fromUid: string;
  toUid: string;
}): Promise<void> {
  await callTool(params.profileName, params.userDataDir, "drag", {
    pageId: parsePageId(params.targetId),
    from_uid: params.fromUid,
    to_uid: params.toUid,
  });
}

export async function uploadChromeMcpFile(params: {
  profileName: string;
  userDataDir?: string;
  targetId: string;
  uid: string;
  filePath: string;
}): Promise<void> {
  await callTool(params.profileName, params.userDataDir, "upload_file", {
    pageId: parsePageId(params.targetId),
    uid: params.uid,
    filePath: params.filePath,
  });
}

export async function pressChromeMcpKey(params: {
  profileName: string;
  userDataDir?: string;
  targetId: string;
  key: string;
}): Promise<void> {
  await callTool(params.profileName, params.userDataDir, "press_key", {
    pageId: parsePageId(params.targetId),
    // chrome-devtools-mcp takes Puppeteer's key names, which are Playwright's.
    key: normalizePressKey(params.key),
  });
}

export async function resizeChromeMcpPage(params: {
  profileName: string;
  userDataDir?: string;
  targetId: string;
  width: number;
  height: number;
}): Promise<void> {
  await callTool(params.profileName, params.userDataDir, "resize_page", {
    pageId: parsePageId(params.targetId),
    width: params.width,
    height: params.height,
  });
}

export async function handleChromeMcpDialog(params: {
  profileName: string;
  userDataDir?: string;
  targetId: string;
  action: "accept" | "dismiss";
  promptText?: string;
}): Promise<void> {
  await callTool(params.profileName, params.userDataDir, "handle_dialog", {
    pageId: parsePageId(params.targetId),
    action: params.action,
    ...(params.promptText ? { promptText: params.promptText } : {}),
  });
}

export async function evaluateChromeMcpScript(params: {
  profileName: string;
  userDataDir?: string;
  targetId: string;
  fn: string;
  args?: string[];
}): Promise<unknown> {
  const result = await callTool(params.profileName, params.userDataDir, "evaluate_script", {
    pageId: parsePageId(params.targetId),
    function: params.fn,
    ...(params.args?.length ? { args: params.args } : {}),
  });
  return extractJsonMessage(result);
}

export async function waitForChromeMcpText(params: {
  profileName: string;
  userDataDir?: string;
  targetId: string;
  text: string[];
  timeoutMs?: number;
}): Promise<void> {
  await callTool(params.profileName, params.userDataDir, "wait_for", {
    pageId: parsePageId(params.targetId),
    text: params.text,
    ...(typeof params.timeoutMs === "number" ? { timeout: params.timeoutMs } : {}),
  });
}

export function setChromeMcpSessionFactoryForTest(factory: ChromeMcpSessionFactory | null): void {
  chromeMcpState.sessionFactory = factory;
}

export async function resetChromeMcpSessionsForTest(): Promise<void> {
  await stopAllChromeMcpSessions({ preventNew: true });
  chromeMcpState.sessionFactory = null;
  chromeMcpState.sessionsAccepting = true;
  pendingSessions.clear();
  closingSessions.clear();
  readySessions.clear();
  failedSessions.clear();
}
