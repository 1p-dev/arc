import type { Browser, BrowserContext, CDPSession, ConsoleMessage, Page, Request, Response } from "playwright-core";
import { chromium } from "playwright-core";
import { formatErrorMessage } from "../infra/errors.js";
import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { withTimeout } from "../infra/timeout.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { markBrowserActionStep } from "./action-steps.js";
import {
  getActiveBrowserAgentProfile,
  getAgentBrowserSessionKey,
  getAttachedBrowserAgentProfile,
  getBrowserAgentActivity,
  markBrowserAgentConnectionAttached,
  markBrowserAgentConnectionDetached,
} from "./agent-activity.js";
import { withNoProxyForCdpUrl } from "./cdp-proxy-bypass.js";
import { cdpRelayConnectOptionsForUrl } from "./cdp-relay/registry.js";
import {
  closeUnresponsivePageTargets,
  describeUnresponsiveTargets,
  findUnresponsivePageTargets,
  type UnresponsivePageTarget,
} from "./cdp-target-health.js";
import {
  appendCdpPath,
  fetchJson,
  getHeadersWithAuth,
  normalizeCdpHttpBaseForJsonEndpoints,
  withCdpSocket,
} from "./cdp.helpers.js";
import { normalizeCdpWsUrl } from "./cdp.js";
import { getChromeWebSocketUrl } from "./chrome.js";
import {
  BrowserTabNotFoundError,
  BrowserTargetUnresponsiveError,
  describeRecoveryClosedTab,
  describeTabNotFound,
  describeTabNotFoundUnlisted,
  describeUnreachableTab,
  describeUnresponsivePage,
} from "./errors.js";
import {
  assertBrowserNavigationAllowed,
  assertBrowserNavigationRedirectChainAllowed,
  assertBrowserNavigationResultAllowed,
  withBrowserNavigationPolicy,
} from "./navigation-guard.js";
import { isSnapshotRef } from "./pw-role-snapshot.js";
import { withPageScopedCdpClient } from "./pw-session.page-cdp.js";
import { findRecoveryClosedTarget, rememberRecoveryClosedTargets } from "./recovery-closed-tabs.js";
import { ensureStickySecretFieldTracker } from "./secret-fields.isolated.js";
import {
  installStickySecretFieldTrackerInPage,
  markPageCdpRelayStickyTracker,
  SECRET_AUTOCOMPLETE_TOKENS,
} from "./secret-fields.js";
import { getVisualBrowserBackendForCdpUrl, type VisualBrowserBackend } from "./visual-browser-registry.js";

const log = createSubsystemLogger("browser").child("attach");

export function isCdpAttachTimeoutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : textFromUnknown(error ?? "");
  return message.includes("connectOverCDP") && message.includes("Timeout");
}

export type BrowserConsoleMessage = {
  type: string;
  text: string;
  timestamp: string;
  location?: { url?: string; lineNumber?: number; columnNumber?: number };
};

export type BrowserPageError = {
  message: string;
  name?: string;
  stack?: string;
  timestamp: string;
};

export type BrowserNetworkRequest = {
  id: string;
  timestamp: string;
  method: string;
  url: string;
  resourceType?: string;
  status?: number;
  ok?: boolean;
  failureText?: string;
};

type SnapshotForAIResult = { full: string; incremental?: string };
type SnapshotForAIOptions = { timeout?: number; track?: string };

export type WithSnapshotForAI = {
  _snapshotForAI?: (options?: SnapshotForAIOptions) => Promise<SnapshotForAIResult>;
};

type TargetInfoResponse = {
  targetInfo?: {
    targetId?: string;
  };
};

type ConnectedBrowser = {
  browser: Browser;
  cdpUrl: string;
  noDefaults: boolean;
  onDisconnected?: () => void;
  visualBackend?: VisualBrowserBackend;
  visualBackendSession?: CDPSession;
  visualBackendPending?: {
    backend: VisualBrowserBackend;
    promise: Promise<void>;
  };
};

type PageState = {
  console: BrowserConsoleMessage[];
  errors: BrowserPageError[];
  requests: BrowserNetworkRequest[];
  requestIds: WeakMap<Request, string>;
  nextRequestId: number;
  armIdUpload: number;
  armIdDialog: number;
  armIdDownload: number;
  /**
   * Role-based refs from the last role snapshot (e.g. e1/e2).
   * Mode "role" refs are generated from ariaSnapshot and resolved via getByRole.
   * Mode "aria" refs are Playwright aria-ref ids and resolved via `aria-ref=...`.
   */
  roleRefs?: Record<string, { role: string; name?: string; nth?: number }>;
  roleRefsMode?: "role" | "aria";
  roleRefsFrameSelector?: string;
};

type RoleRefs = NonNullable<PageState["roleRefs"]>;
type RoleRefsCacheEntry = {
  refs: RoleRefs;
  frameSelector?: string;
  mode?: NonNullable<PageState["roleRefsMode"]>;
};

type ContextState = {
  traceActive: boolean;
};

const pageStates = new WeakMap<Page, PageState>();
const contextStates = new WeakMap<BrowserContext, ContextState>();
const observedContexts = new WeakSet<BrowserContext>();
const observedPages = new WeakSet<Page>();

// Best-effort cache to make role refs stable even if Playwright returns a different Page object
// for the same CDP target across requests.
const roleRefsByTarget = new Map<string, RoleRefsCacheEntry>();
const MAX_ROLE_REFS_CACHE = 50;

const MAX_CONSOLE_MESSAGES = 500;
const MAX_PAGE_ERRORS = 200;
const MAX_NETWORK_REQUESTS = 500;

const cachedByCdpUrl = new Map<string, ConnectedBrowser>();
const connectingByCdpUrl = new Map<string, Promise<ConnectedBrowser>>();

function normalizeCdpUrl(raw: string) {
  return raw.replace(/\/$/, "");
}

function findNetworkRequestById(state: PageState, id: string): BrowserNetworkRequest | undefined {
  for (let i = state.requests.length - 1; i >= 0; i -= 1) {
    const candidate = state.requests[i];
    if (candidate && candidate.id === id) {
      return candidate;
    }
  }
  return undefined;
}

function roleRefsKey(cdpUrl: string, targetId: string) {
  return `${normalizeCdpUrl(cdpUrl)}::${targetId}`;
}

export function rememberRoleRefsForTarget(opts: {
  cdpUrl: string;
  targetId: string;
  refs: RoleRefs;
  frameSelector?: string;
  mode?: NonNullable<PageState["roleRefsMode"]>;
}): void {
  const targetId = opts.targetId.trim();
  if (!targetId) {
    return;
  }
  roleRefsByTarget.set(roleRefsKey(opts.cdpUrl, targetId), {
    refs: opts.refs,
    ...(opts.frameSelector ? { frameSelector: opts.frameSelector } : {}),
    ...(opts.mode ? { mode: opts.mode } : {}),
  });
  while (roleRefsByTarget.size > MAX_ROLE_REFS_CACHE) {
    const first = roleRefsByTarget.keys().next();
    if (first.done) {
      break;
    }
    roleRefsByTarget.delete(first.value);
  }
}

export function storeRoleRefsForTarget(opts: {
  page: Page;
  cdpUrl: string;
  targetId?: string;
  refs: RoleRefs;
  frameSelector?: string;
  mode: NonNullable<PageState["roleRefsMode"]>;
}): void {
  const state = ensurePageState(opts.page);
  state.roleRefs = opts.refs;
  state.roleRefsFrameSelector = opts.frameSelector;
  state.roleRefsMode = opts.mode;
  if (!opts.targetId?.trim()) {
    return;
  }
  rememberRoleRefsForTarget({
    cdpUrl: opts.cdpUrl,
    targetId: opts.targetId,
    refs: opts.refs,
    frameSelector: opts.frameSelector,
    mode: opts.mode,
  });
}

export function restoreRoleRefsForTarget(opts: { cdpUrl: string; targetId?: string; page: Page }): void {
  const targetId = opts.targetId?.trim() || "";
  if (!targetId) {
    return;
  }
  const cached = roleRefsByTarget.get(roleRefsKey(opts.cdpUrl, targetId));
  if (!cached) {
    return;
  }
  const state = ensurePageState(opts.page);
  if (state.roleRefs) {
    return;
  }
  state.roleRefs = cached.refs;
  state.roleRefsFrameSelector = cached.frameSelector;
  state.roleRefsMode = cached.mode;
}

export function ensurePageState(page: Page): PageState {
  const existing = pageStates.get(page);
  if (existing) {
    return existing;
  }

  const state: PageState = {
    console: [],
    errors: [],
    requests: [],
    requestIds: new WeakMap(),
    nextRequestId: 0,
    armIdUpload: 0,
    armIdDialog: 0,
    armIdDownload: 0,
  };
  pageStates.set(page, state);

  if (!observedPages.has(page)) {
    observedPages.add(page);
    page.on("console", (msg: ConsoleMessage) => {
      const entry: BrowserConsoleMessage = {
        type: msg.type(),
        text: msg.text(),
        timestamp: new Date().toISOString(),
        location: msg.location(),
      };
      state.console.push(entry);
      if (state.console.length > MAX_CONSOLE_MESSAGES) {
        state.console.shift();
      }
    });
    page.on("pageerror", (err: Error) => {
      state.errors.push({
        message: err?.message ? err.message : String(err),
        name: err?.name ? err.name : undefined,
        stack: err?.stack ? err.stack : undefined,
        timestamp: new Date().toISOString(),
      });
      if (state.errors.length > MAX_PAGE_ERRORS) {
        state.errors.shift();
      }
    });
    page.on("request", (req: Request) => {
      state.nextRequestId += 1;
      const id = `r${state.nextRequestId}`;
      state.requestIds.set(req, id);
      state.requests.push({
        id,
        timestamp: new Date().toISOString(),
        method: req.method(),
        url: req.url(),
        resourceType: req.resourceType(),
      });
      if (state.requests.length > MAX_NETWORK_REQUESTS) {
        state.requests.shift();
      }
    });
    page.on("response", (resp: Response) => {
      const req = resp.request();
      const id = state.requestIds.get(req);
      if (!id) {
        return;
      }
      const rec = findNetworkRequestById(state, id);
      if (!rec) {
        return;
      }
      rec.status = resp.status();
      rec.ok = resp.ok();
    });
    page.on("requestfailed", (req: Request) => {
      const id = state.requestIds.get(req);
      if (!id) {
        return;
      }
      const rec = findNetworkRequestById(state, id);
      if (!rec) {
        return;
      }
      rec.failureText = req.failure()?.errorText;
      rec.ok = false;
    });
    page.on("close", () => {
      pageStates.delete(page);
      observedPages.delete(page);
    });
  }

  return state;
}

const CONTEXT_SECRET_TRACKER_TIMEOUT_MS = 1500;

type ObserveContextOptions = {
  /**
   * Sidekick CDP relays keep one persistent tab CDP session across Playwright
   * reconnects. The relay turns `Runtime` off and on for each later client, so
   * Chromium lists the page's existing contexts to it as on a fresh connect.
   * Marking relay pages keeps eager `frame.evaluate` (protecting already-loaded
   * pages before any probe), and bounds it once at
   * `STICKY_TRACKER_RELAY_FRAME_TIMEOUT_MS` should a context still be missing.
   */
  isCdpRelay?: boolean;
};

async function observeContext(context: BrowserContext, opts?: ObserveContextOptions): Promise<void> {
  if (observedContexts.has(context)) {
    return;
  }
  observedContexts.add(context);
  ensureContextState(context);

  const isCdpRelay = Boolean(opts?.isCdpRelay);
  const installTasks: Array<Promise<unknown>> = [];
  if (isCdpRelay && typeof context.addInitScript === "function") {
    const tokens = [...SECRET_AUTOCOMPLETE_TOKENS]; // secret-scan-ok: autocomplete tokens, not credentials
    installTasks.push(context.addInitScript(installStickySecretFieldTrackerInPage, tokens).catch(() => {}));
  }

  for (const page of context.pages()) {
    ensurePageState(page);
    if (isCdpRelay) {
      markPageCdpRelayStickyTracker(page);
    }
    installTasks.push(ensureStickySecretFieldTracker(page).catch(() => {}));
  }
  context.on("page", (page) => {
    ensurePageState(page);
    if (isCdpRelay) {
      markPageCdpRelayStickyTracker(page);
    }
    void ensureStickySecretFieldTracker(page).catch(() => {});
  });

  if (installTasks.length > 0) {
    await withTimeout(() => Promise.all(installTasks), {
      timeoutMs: CONTEXT_SECRET_TRACKER_TIMEOUT_MS,
      label: "sticky secret-field tracker context install",
    }).catch(() => {});
  }
}

export function ensureContextState(context: BrowserContext): ContextState {
  const existing = contextStates.get(context);
  if (existing) {
    return existing;
  }
  const state: ContextState = { traceActive: false };
  contextStates.set(context, state);
  return state;
}

async function observeBrowser(browser: Browser, opts?: ObserveContextOptions): Promise<void> {
  await Promise.all(browser.contexts().map((context) => observeContext(context, opts)));
}

async function ensureVisualBrowserAutomationAttached(connected: ConnectedBrowser): Promise<void> {
  const backend = getVisualBrowserBackendForCdpUrl(connected.cdpUrl);
  if (!backend) {
    await connected.visualBackendSession?.detach().catch(() => {});
    delete connected.visualBackend;
    delete connected.visualBackendSession;
    return;
  }
  if (connected.visualBackend === backend && connected.visualBackendSession) {
    return;
  }
  if (connected.visualBackendPending?.backend === backend) {
    await connected.visualBackendPending.promise;
    return;
  }

  const promise = (async () => {
    await connected.visualBackendSession?.detach().catch(() => {});
    delete connected.visualBackendSession;
    const session = await connected.browser.newBrowserCDPSession();
    try {
      await backend.onAutomationAttached(
        session.send.bind(session) as Parameters<VisualBrowserBackend["onAutomationAttached"]>[0],
      );
      connected.visualBackendSession = session;
    } catch (error) {
      await session.detach().catch(() => {});
      throw error;
    }
  })();
  connected.visualBackendPending = { backend, promise };
  try {
    await promise;
    connected.visualBackend = backend;
  } finally {
    if (connected.visualBackendPending?.promise === promise) {
      delete connected.visualBackendPending;
    }
  }
}

async function connectBrowser(cdpUrl: string): Promise<ConnectedBrowser> {
  const normalized = normalizeCdpUrl(cdpUrl);
  const agentProfile = getActiveBrowserAgentProfile(normalized);
  const cached = cachedByCdpUrl.get(normalized);
  if (cached) {
    if (getVisualBrowserBackendForCdpUrl(normalized) && !cached.noDefaults) {
      cachedByCdpUrl.delete(normalized);
      if (cached.onDisconnected && typeof cached.browser.off === "function") {
        cached.browser.off("disconnected", cached.onDisconnected);
      }
      markBrowserAgentConnectionDetached(normalized);
      await cached.browser.close().catch(() => {});
      return await connectBrowser(normalized);
    }
    await ensureVisualBrowserAutomationAttached(cached);
    if (agentProfile) {
      markBrowserAgentConnectionAttached(agentProfile, normalized);
    }
    return cached;
  }
  const connecting = connectingByCdpUrl.get(normalized);
  if (connecting) {
    const connected = await connecting;
    if (agentProfile) {
      markBrowserAgentConnectionAttached(agentProfile, normalized);
    }
    return connected;
  }

  const connectWithRetry = async (): Promise<ConnectedBrowser> => {
    let lastErr: unknown;
    let recoveryAttempted = false;
    let wedgedTargets: UnresponsivePageTarget[] = [];

    // Playwright's attach waits for every existing page to initialize, so one
    // wedged renderer times out the whole connection and keeps doing so until
    // that target is gone. Find it, close it, and let the next attempt through
    // (old tracker #373).
    const recoverFromWedgedTargets = async (browserWsUrl: string): Promise<void> => {
      if (recoveryAttempted) {
        return;
      }
      recoveryAttempted = true;
      const found = await findUnresponsivePageTargets({ wsUrl: browserWsUrl }).catch((err) => {
        log.warn(`evt=browser.attach.probe_failed cdpUrl=${normalized} error=${formatErrorMessage(err)}`);
        return null;
      });
      if (!found) {
        return;
      }
      if (found.unresponsive.length === 0) {
        log.warn(
          `evt=browser.attach.timeout cdpUrl=${normalized} pageTargets=${found.checked} ` +
            `unresponsive=0 note=attach timed out while every page answered`,
        );
        return;
      }
      wedgedTargets = found.unresponsive;
      log.warn(
        `evt=browser.attach.blocked cdpUrl=${normalized} pageTargets=${found.checked} ` +
          `unresponsive=${found.unresponsive.length} pages="${describeUnresponsiveTargets(found.unresponsive)}"`,
      );
      const closed = await closeUnresponsivePageTargets({
        wsUrl: browserWsUrl,
        targets: found.unresponsive,
      }).catch(() => []);
      rememberRecoveryClosedTargets(normalized, closed);
      log.info(
        `evt=browser.attach.recovery cdpUrl=${normalized} closed=${closed.length} ` +
          `pages="${describeUnresponsiveTargets(closed)}"`,
      );
    };

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const timeout = 5000 + attempt * 2000;
        const wsUrl = await getChromeWebSocketUrl(normalized, timeout).catch(() => null);
        const endpoint = wsUrl ?? normalized;
        const headers = getHeadersWithAuth(endpoint);
        // A browser this runtime does not own is connected to with Playwright's
        // own `noDefaults`: the visible browser wants its own context defaults
        // left alone, and a person's browser behind a CDP relay cannot answer
        // `Browser.setDownloadBehavior` at all (`cdp-relay/shims.ts`), so
        // without the flag `connectOverCDP` fails at connect.
        const isCdpRelay = Boolean(cdpRelayConnectOptionsForUrl(normalized)?.noDefaults);
        const noDefaults = Boolean(getVisualBrowserBackendForCdpUrl(normalized)) || isCdpRelay;
        // Bypass proxy for loopback CDP connections (#31219)
        const browser = await withNoProxyForCdpUrl(endpoint, () =>
          chromium.connectOverCDP(endpoint, { timeout, headers, noDefaults }),
        );
        const onDisconnected = () => {
          const current = cachedByCdpUrl.get(normalized);
          if (current?.browser === browser) {
            cachedByCdpUrl.delete(normalized);
          }
          markBrowserAgentConnectionDetached(normalized);
        };
        const connected: ConnectedBrowser = {
          browser,
          cdpUrl: normalized,
          noDefaults,
          onDisconnected,
        };
        try {
          await ensureVisualBrowserAutomationAttached(connected);
        } catch (error) {
          await browser.close().catch(() => {});
          throw error;
        }
        cachedByCdpUrl.set(normalized, connected);
        if (agentProfile) {
          markBrowserAgentConnectionAttached(agentProfile, normalized);
        }
        browser.on("disconnected", onDisconnected);
        await observeBrowser(browser, { isCdpRelay });
        return connected;
      } catch (err) {
        lastErr = err;
        // Don't retry rate-limit errors; retrying worsens the 429.
        const errMsg = err instanceof Error ? err.message : String(err);
        if (errMsg.includes("rate limit")) {
          break;
        }
        if (isCdpAttachTimeoutError(err)) {
          const browserWsUrl = await getChromeWebSocketUrl(normalized, 2000).catch(() => null);
          if (browserWsUrl) {
            await recoverFromWedgedTargets(browserWsUrl);
          }
        }
        const delay = 250 + attempt * 250;
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    if (wedgedTargets.length > 0 && isCdpAttachTimeoutError(lastErr)) {
      // The caller is an agent, so say what blocked it and what changed, not
      // just that a timeout elapsed.
      throw new Error(
        `Could not attach to the browser: ${wedgedTargets.length} page(s) stopped responding ` +
          `and blocked the connection (${describeUnresponsiveTargets(wedgedTargets)}). ` +
          `Those pages were closed. Retry the browser action; if it fails again, restart the ` +
          `browser profile and avoid reopening that page.`,
      );
    }
    if (lastErr instanceof Error) {
      throw lastErr;
    }
    const message = lastErr ? formatErrorMessage(lastErr) : "CDP connect failed";
    throw new Error(message);
  };

  const pending = connectWithRetry().finally(() => {
    connectingByCdpUrl.delete(normalized);
  });
  connectingByCdpUrl.set(normalized, pending);

  return await pending;
}

async function getAllPages(browser: Browser): Promise<Page[]> {
  const contexts = browser.contexts();
  const pages = contexts.flatMap((c) => c.pages());
  return pages;
}

/**
 * A page-scoped CDP exchange on a wedged renderer never returns, and one such
 * page used to hang every lookup for every caller until the transport gave up
 * at 65 s (#625). Bounded; a page that does not answer is simply not matched
 * this way and falls through to the /json/list URL match.
 */
export const PAGE_TARGET_ID_PROBE_TIMEOUT_MS = 3000;

/** An answer within `timeoutMs`, as a value; a rejection still throws. It stops waiting only. */
async function withDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ ok: true; value: T } | { ok: false }> {
  let deadline: AbortSignal | undefined;
  try {
    const value = await withTimeout(
      (signal) => {
        deadline = signal;
        return promise;
      },
      { timeoutMs, label: "page target probe" },
    );
    return { ok: true, value };
  } catch (error) {
    // Only this deadline is a value; any other rejection, a timeout inside included,
    // still throws as before.
    if (deadline?.aborted && error === deadline.reason) {
      return { ok: false };
    }
    throw error;
  }
}

async function pageTargetId(page: Page): Promise<string | null> {
  const opening = page.context().newCDPSession(page);
  const session = await withDeadline(opening, PAGE_TARGET_ID_PROBE_TIMEOUT_MS);
  if (!session.ok) {
    // Detach the session if it ever does arrive; do not wait for it.
    opening.then((late) => late.detach().catch(() => {})).catch(() => {});
    return null;
  }
  try {
    const info = await withDeadline(
      session.value.send("Target.getTargetInfo") as Promise<TargetInfoResponse>,
      PAGE_TARGET_ID_PROBE_TIMEOUT_MS,
    );
    if (!info.ok) {
      return null;
    }
    const targetId = (info.value?.targetInfo?.targetId ?? "").trim();
    return targetId || null;
  } finally {
    session.value.detach().catch(() => {});
  }
}

function isPlaywrightTimeout(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return err.name === "TimeoutError" || /Timeout \d+ms exceeded/.test(err.message);
}

/**
 * Run a renderer-bound Playwright step; a timeout becomes the same diagnosis
 * the raw CDP paths give, naming the page and the step (#625).
 */
export async function withRendererDiagnosis<T>(params: {
  page: Page;
  step: string;
  waitedMs: number;
  run: () => Promise<T>;
}): Promise<T> {
  try {
    return await params.run();
  } catch (err) {
    if (isPlaywrightTimeout(err)) {
      let pageLabel = "";
      try {
        pageLabel = params.page.url();
      } catch {
        pageLabel = "";
      }
      throw new BrowserTargetUnresponsiveError(
        describeUnresponsivePage({
          pageLabel: pageLabel || "(unknown url)",
          waitedMs: params.waitedMs,
          step: params.step,
        }),
        { cause: err },
      );
    }
    throw err;
  }
}

/**
 * The page at the target's address, when only one page and one tab can be
 * meant. Several tabs can share an address, and the browser lists them newest
 * first while Playwright holds them in the order it met them, so a position in
 * one list says nothing about the other: pairing them that way could run clicks
 * and evaluates in one tab while the screenshot, which goes straight to the
 * tab's own socket, showed another.
 */
function matchPageByTargetList(
  unidentifiedPages: Page[],
  targets: Array<{ id: string; url: string; title?: string }>,
  targetId: string,
  identifiedIds: ReadonlySet<string>,
): Page | null {
  const target = targets.find((entry) => entry.id === targetId);
  if (!target) {
    return null;
  }
  // One tab and one page in the whole browser are each other, whatever address either gives.
  if (targets.length === 1 && unidentifiedPages.length === 1 && identifiedIds.size === 0) {
    return unidentifiedPages[0] ?? null;
  }
  const sameUrlTargets = targets.filter((entry) => entry.url === target.url && !identifiedIds.has(entry.id));
  const sameUrlPages = unidentifiedPages.filter((page) => page.url() === target.url);
  return sameUrlTargets.length === 1 && sameUrlPages.length === 1 ? (sameUrlPages[0] ?? null) : null;
}

async function findPageByTargetIdViaTargetList(
  unidentifiedPages: Page[],
  targetId: string,
  cdpUrl: string,
  identifiedIds: ReadonlySet<string>,
): Promise<Page | null> {
  const cdpHttpBase = normalizeCdpHttpBaseForJsonEndpoints(cdpUrl);
  const targets = await fetchJson<
    Array<{
      id: string;
      url: string;
      title?: string;
      type?: string;
    }>
  >(appendCdpPath(cdpHttpBase, "/json/list"), 2000);
  // A frame or a worker is listed too, and one at the page's own address is not a second tab.
  const tabs = targets.filter((entry) => (entry.type ?? "page") === "page");
  return matchPageByTargetList(unidentifiedPages, tabs, targetId, identifiedIds);
}

/** How one page lookup went, for the "listed but no page" line: counts only, never a page's address or title. */
type PageLookupTally = { pages: number; otherId: number; timedOut: number; failed: number; byUrl: string };

function describePageLookupTally(tally: PageLookupTally): string {
  return `playwrightPages=${tally.pages} otherId=${tally.otherId} timedOut=${tally.timedOut} failed=${tally.failed} byUrl=${tally.byUrl}`;
}

async function findPageByTargetId(
  browser: Browser,
  targetId: string,
  cdpUrl?: string,
  tally?: PageLookupTally,
): Promise<Page | null> {
  const pages = await getAllPages(browser);
  if (tally) {
    tally.pages = pages.length;
  }
  // A page that named itself as another tab is never the one asked for.
  const unidentifiedPages: Page[] = [];
  const identifiedIds = new Set<string>();
  for (const page of pages) {
    let tid: string | null = null;
    try {
      tid = await pageTargetId(page);
      if (tally && tid === null) {
        // pageTargetId answers null when its session or its target read ran past the probe deadline (or, rarely, an empty id).
        tally.timedOut += 1;
      }
    } catch {
      tid = null;
      if (tally) {
        tally.failed += 1;
      }
    }
    if (tid && tid === targetId) {
      return page;
    }
    if (!tid) {
      unidentifiedPages.push(page);
      continue;
    }
    identifiedIds.add(tid);
    if (tally) {
      tally.otherId += 1;
    }
  }
  if (cdpUrl) {
    try {
      const byUrl = await findPageByTargetIdViaTargetList(unidentifiedPages, targetId, cdpUrl, identifiedIds);
      if (tally) {
        tally.byUrl = byUrl ? "matched" : "no-single-match";
      }
      return byUrl;
    } catch {
      // Ignore fetch errors and fall through to return null.
      if (tally) {
        tally.byUrl = "list-failed";
      }
    }
  }
  return null;
}

function newPageLookupTally(): PageLookupTally {
  return { pages: 0, otherId: 0, timedOut: 0, failed: 0, byUrl: "not-tried" };
}

async function resolvePageByTargetIdOrThrow(opts: { cdpUrl: string; targetId: string }): Promise<Page> {
  const { browser } = await connectBrowser(opts.cdpUrl);
  const tally = newPageLookupTally();
  const page = await findPageByTargetId(browser, opts.targetId, opts.cdpUrl, tally);
  if (!page) {
    throw await tabNotFoundForTarget(opts.cdpUrl, opts.targetId, tally);
  }
  return page;
}

/** The tabs the browser lists, as the tabs action names them, or null when it will not say. */
async function listBrowserPageTabs(cdpUrl: string): Promise<Array<{ targetId: string; url: string }> | null> {
  try {
    const targets = await fetchJson<Array<{ id?: string; url?: string; type?: string }>>(
      appendCdpPath(normalizeCdpHttpBaseForJsonEndpoints(cdpUrl), "/json/list"),
      2000,
    );
    return targets
      .filter((target) => Boolean(target.id) && (target.type ?? "page") === "page")
      .map((target) => ({ targetId: target.id ?? "", url: target.url ?? "" }));
  } catch {
    return null;
  }
}

/**
 * The "tab not found" for a target Playwright holds no page for. It carries
 * the tabs the browser lists, so the agent sees what it can switch to, and
 * says so when the browser lists the very id it asked for (seen on mai on
 * 2026-10-08: a freshly opened tab failed two snapshots this way, bare).
 */
async function tabNotFoundForTarget(
  cdpUrl: string,
  targetId: string,
  tally?: PageLookupTally,
): Promise<BrowserTabNotFoundError> {
  const closed = findRecoveryClosedTarget(cdpUrl, targetId);
  if (closed) {
    return new BrowserTabNotFoundError(describeRecoveryClosedTab(closed));
  }
  const tabs = await listBrowserPageTabs(cdpUrl);
  if (!tabs) {
    return new BrowserTabNotFoundError(describeTabNotFoundUnlisted({ targetId }));
  }
  const listed = tabs.find((tab) => tab.targetId === targetId);
  if (listed) {
    // Counts only: the tab's address stays in the error the agent reads, never in the log.
    log.warn(
      `target ${targetId} is listed by the browser but Playwright holds no page for it: listedTabs=${tabs.length}` +
        (tally ? ` ${describePageLookupTally(tally)}` : ""),
    );
    return new BrowserTabNotFoundError(describeUnreachableTab({ targetId, url: listed.url, tabs }));
  }
  return new BrowserTabNotFoundError(describeTabNotFound({ targetId, tabs }));
}

export async function getPageForTargetId(opts: { cdpUrl: string; targetId?: string }): Promise<Page> {
  markBrowserActionStep("connect");
  const { browser } = await connectBrowser(opts.cdpUrl);
  markBrowserActionStep("lookup");
  const pages = await getAllPages(browser);
  if (!pages.length) {
    throw new Error("No pages available in the connected browser.");
  }
  const first = pages[0];
  if (!opts.targetId) {
    markBrowserActionStep("action");
    return first;
  }
  const tally = newPageLookupTally();
  const found = await findPageByTargetId(browser, opts.targetId, opts.cdpUrl, tally);
  if (!found) {
    // A page the recovery just closed is never silently swapped for another one.
    const closed = findRecoveryClosedTarget(opts.cdpUrl, opts.targetId);
    if (closed) {
      throw new BrowserTabNotFoundError(describeRecoveryClosedTab(closed));
    }
    // Never the only page Playwright holds instead: chats share the browser, and that page can be another chat's.
    throw await tabNotFoundForTarget(opts.cdpUrl, opts.targetId, tally);
  }
  markBrowserActionStep("action");
  return found;
}

export function refLocator(page: Page, ref: string) {
  const normalized = ref.startsWith("@") ? ref.slice(1) : ref.startsWith("ref=") ? ref.slice(4) : ref;

  if (/^ax\d+$/i.test(normalized)) {
    throw new Error(
      `Ref "${normalized}" is a raw accessibility node from snapshotFormat="aria" and is not actionable. Run a new snapshot with snapshotFormat="ai" and refs="aria", then use its e... ref.`,
    );
  }

  if (isSnapshotRef(normalized)) {
    const state = pageStates.get(page);
    if (state?.roleRefsMode === "aria") {
      const scope = state.roleRefsFrameSelector ? page.frameLocator(state.roleRefsFrameSelector) : page;
      return scope.locator(`aria-ref=${normalized}`);
    }
    const info = state?.roleRefs?.[normalized];
    if (!info) {
      throw new Error(`Unknown ref "${normalized}". Run a new snapshot and use a ref from that snapshot.`);
    }
    const scope = state?.roleRefsFrameSelector ? page.frameLocator(state.roleRefsFrameSelector) : page;
    const locAny = scope as unknown as {
      getByRole: (role: never, opts?: { name?: string; exact?: boolean }) => ReturnType<Page["getByRole"]>;
    };
    const locator = info.name
      ? locAny.getByRole(info.role as never, { name: info.name, exact: true })
      : locAny.getByRole(info.role as never);
    return info.nth !== undefined ? locator.nth(info.nth) : locator;
  }

  return page.locator(`aria-ref=${normalized}`);
}

export async function closePlaywrightBrowserConnection(opts?: { cdpUrl?: string }): Promise<void> {
  const normalized = opts?.cdpUrl ? normalizeCdpUrl(opts.cdpUrl) : null;

  if (normalized) {
    const cur = cachedByCdpUrl.get(normalized);
    cachedByCdpUrl.delete(normalized);
    connectingByCdpUrl.delete(normalized);
    if (!cur) {
      return;
    }
    if (cur.onDisconnected && typeof cur.browser.off === "function") {
      cur.browser.off("disconnected", cur.onDisconnected);
    }
    markBrowserAgentConnectionDetached(normalized);
    await cur.browser.close().catch(() => {});
    return;
  }

  const connections = Array.from(cachedByCdpUrl.values());
  cachedByCdpUrl.clear();
  connectingByCdpUrl.clear();
  for (const cur of connections) {
    if (cur.onDisconnected && typeof cur.browser.off === "function") {
      cur.browser.off("disconnected", cur.onDisconnected);
    }
    markBrowserAgentConnectionDetached(cur.cdpUrl);
    await cur.browser.close().catch(() => {});
  }
}

function cdpSocketNeedsAttach(wsUrl: string): boolean {
  try {
    const pathname = new URL(wsUrl).pathname;
    return pathname === "/cdp" || pathname.endsWith("/cdp") || pathname.includes("/devtools/browser/");
  } catch {
    return false;
  }
}

async function tryTerminateExecutionViaCdp(opts: { cdpUrl: string; targetId: string }): Promise<void> {
  const cdpHttpBase = normalizeCdpHttpBaseForJsonEndpoints(opts.cdpUrl);
  const listUrl = appendCdpPath(cdpHttpBase, "/json/list");

  const pages = await fetchJson<
    Array<{
      id?: string;
      webSocketDebuggerUrl?: string;
    }>
  >(listUrl, 2000).catch(() => null);
  if (!pages || pages.length === 0) {
    return;
  }

  const target = pages.find((p) => (p.id ?? "").trim() === opts.targetId);
  const wsUrlRaw = (target?.webSocketDebuggerUrl ?? "").trim();
  if (!wsUrlRaw) {
    return;
  }
  const wsUrl = normalizeCdpWsUrl(wsUrlRaw, cdpHttpBase);
  const needsAttach = cdpSocketNeedsAttach(wsUrl);

  await withCdpSocket(
    wsUrl,
    async (send) => {
      let sessionId: string | undefined;
      try {
        if (needsAttach) {
          // Stop waiting only; any failure here is ignored below.
          const attached = (await withTimeout(
            () => send("Target.attachToTarget", { targetId: opts.targetId, flatten: true }),
            { timeoutMs: 1500, label: "CDP attach" },
          )) as { sessionId?: unknown };
          if (typeof attached?.sessionId === "string" && attached.sessionId.trim()) {
            sessionId = attached.sessionId;
          }
        }
        await withTimeout(() => send("Runtime.terminateExecution", undefined, sessionId), {
          timeoutMs: 1500,
          label: "CDP terminateExecution",
        });
        if (sessionId) {
          // Best-effort cleanup; not required for termination to take effect.
          void send("Target.detachFromTarget", { sessionId }).catch(() => {});
        }
      } catch {
        // Best-effort; ignore
      }
    },
    { handshakeTimeoutMs: 2000 },
  ).catch(() => {});
}

/**
 * Best-effort cancellation for stuck page operations.
 *
 * Playwright serializes CDP commands per page; a long-running or stuck operation (notably evaluate)
 * can block all subsequent commands. We cannot safely "cancel" an individual command, and we do
 * not want to close the actual Chromium tab. Instead, we disconnect Playwright's CDP connection
 * so in-flight commands fail fast and the next request reconnects transparently.
 *
 * IMPORTANT: We CANNOT call Connection.close() because Playwright shares a single Connection
 * across all objects (BrowserType, Browser, etc.). Closing it corrupts the entire Playwright
 * instance, preventing reconnection.
 *
 * Instead we:
 * 1. Null out `cached` so the next call triggers a fresh connectOverCDP
 * 2. Fire-and-forget browser.close() — it may hang but won't block us
 * 3. The next connectBrowser() creates a completely new CDP WebSocket connection
 *
 * The old browser.close() eventually resolves when the in-browser evaluate timeout fires,
 * or the old connection gets GC'd. Either way, it doesn't affect the fresh connection.
 */
export async function forceDisconnectPlaywrightForTarget(opts: {
  cdpUrl: string;
  targetId?: string;
  reason?: string;
}): Promise<void> {
  const normalized = normalizeCdpUrl(opts.cdpUrl);
  const cur = cachedByCdpUrl.get(normalized);
  if (!cur) {
    return;
  }
  // Read before the connection is marked detached, which forgets whose it was.
  const profile = getAttachedBrowserAgentProfile(normalized);
  const chat = getAgentBrowserSessionKey();
  log.warn(
    `evt=browser.connection.dropped profile=${profile ? `"${profile}"` : "unknown"} reason="${opts.reason ?? "not given"}"` +
      `${opts.targetId ? ` targetId=${opts.targetId}` : ""}${chat ? ` session=${chat}` : ""}` +
      ` runningCalls=${profile ? getBrowserAgentActivity(profile).activeCalls : "unknown"}`,
  );
  cachedByCdpUrl.delete(normalized);
  markBrowserAgentConnectionDetached(normalized);
  // Also clear the per-url in-flight connect so the next call does a fresh connectOverCDP
  // rather than awaiting a stale promise.
  connectingByCdpUrl.delete(normalized);
  // Remove the "disconnected" listener to prevent the old browser's teardown
  // from racing with a fresh connection and nulling the new cached entry.
  if (cur.onDisconnected && typeof cur.browser.off === "function") {
    cur.browser.off("disconnected", cur.onDisconnected);
  }

  // Best-effort: kill any stuck JS to unblock the target's execution context before we
  // disconnect Playwright's CDP connection.
  const targetId = opts.targetId?.trim() || "";
  if (targetId) {
    await tryTerminateExecutionViaCdp({ cdpUrl: normalized, targetId }).catch(() => {});
  }

  // Fire-and-forget: don't await because browser.close() may hang on the stuck CDP pipe.
  cur.browser.close().catch(() => {});
}

/**
 * List all pages/tabs from the persistent Playwright connection.
 * Used for remote profiles where HTTP-based /json/list is ephemeral.
 */
export async function listPagesViaPlaywright(opts: { cdpUrl: string }): Promise<
  Array<{
    targetId: string;
    title: string;
    url: string;
    type: string;
  }>
> {
  const { browser } = await connectBrowser(opts.cdpUrl);
  const pages = await getAllPages(browser);
  const results: Array<{
    targetId: string;
    title: string;
    url: string;
    type: string;
  }> = [];

  for (const page of pages) {
    const tid = await pageTargetId(page).catch(() => null);
    if (tid) {
      results.push({
        targetId: tid,
        title: await page.title().catch(() => ""),
        url: page.url(),
        type: "page",
      });
    }
  }
  return results;
}

/**
 * Create a new page/tab using the persistent Playwright connection.
 * Used for remote profiles where HTTP-based /json/new is ephemeral.
 * Returns the new page's targetId and metadata.
 */
export async function createPageViaPlaywright(opts: { cdpUrl: string; url: string; ssrfPolicy?: SsrFPolicy }): Promise<{
  targetId: string;
  title: string;
  url: string;
  type: string;
}> {
  const { browser } = await connectBrowser(opts.cdpUrl);
  const isCdpRelay = Boolean(cdpRelayConnectOptionsForUrl(normalizeCdpUrl(opts.cdpUrl))?.noDefaults);
  const context = browser.contexts()[0] ?? (await browser.newContext());
  await observeContext(context, { isCdpRelay });
  ensureContextState(context);

  const page = await context.newPage();
  ensurePageState(page);
  if (isCdpRelay) {
    markPageCdpRelayStickyTracker(page);
  }
  await ensureStickySecretFieldTracker(page);

  // Navigate to the URL
  const targetUrl = opts.url.trim() || "about:blank";
  if (targetUrl !== "about:blank") {
    const navigationPolicy = withBrowserNavigationPolicy(opts.ssrfPolicy);
    await assertBrowserNavigationAllowed({
      url: targetUrl,
      ...navigationPolicy,
    });
    const response = await page.goto(targetUrl, { timeout: 30_000 }).catch(() => {
      // Navigation might fail for some URLs, but page is still created
      return null;
    });
    await assertBrowserNavigationRedirectChainAllowed({
      request: response?.request(),
      ...navigationPolicy,
    });
    await assertBrowserNavigationResultAllowed({
      url: page.url(),
      ...navigationPolicy,
    });
  }

  // Get the targetId for this page
  const tid = await pageTargetId(page).catch(() => null);
  if (!tid) {
    throw new Error("Failed to get targetId for new page");
  }

  return {
    targetId: tid,
    title: await page.title().catch(() => ""),
    url: page.url(),
    type: "page",
  };
}

/**
 * Close a page/tab by targetId using the persistent Playwright connection.
 * Used for remote profiles where HTTP-based /json/close is ephemeral.
 */
export async function closePageByTargetIdViaPlaywright(opts: { cdpUrl: string; targetId: string }): Promise<void> {
  const page = await resolvePageByTargetIdOrThrow(opts);
  await page.close();
}

/**
 * Focus a page/tab by targetId using the persistent Playwright connection.
 * Used for remote profiles where HTTP-based /json/activate can be ephemeral.
 */
export async function focusPageByTargetIdViaPlaywright(opts: { cdpUrl: string; targetId: string }): Promise<void> {
  const page = await resolvePageByTargetIdOrThrow(opts);
  try {
    await page.bringToFront();
  } catch (err) {
    try {
      await withPageScopedCdpClient({
        cdpUrl: opts.cdpUrl,
        page,
        targetId: opts.targetId,
        fn: async (send) => {
          await send("Page.bringToFront");
        },
      });
      return;
    } catch {
      throw err;
    }
  }
}
