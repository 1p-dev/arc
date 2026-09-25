import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  BrowserActionTimedOutError,
  BrowserMemoryCapExceededError,
  BROWSER_WATCHDOG_RECOVERY_BUDGET_MS,
  resolveWatchdogBudgetMs,
  runWatchedBrowserAction,
  type BrowserWatchdogPolicy,
  type BrowserWatchdogRecovery,
} from "../action-watchdog.js";
import { DEFAULT_BROWSER_WATCHDOG_POLICY, resolveProfile } from "../config.js";
import { describeSettingsRelaunch } from "../errors.js";
import type { BrowserRouteContext } from "../server-context.js";
import { registerBrowserAgentRoutes } from "./agent.js";
import { registerBrowserBasicRoutes } from "./basic.js";
import { registerBrowserTabRoutes } from "./tabs.js";
import type { BrowserRequest, BrowserResponse, BrowserRouteHandler, BrowserRouteRegistrar } from "./types.js";
import { getProfileContext } from "./utils.js";

const log = createSubsystemLogger("browser").child("watchdog");

/**
 * The routes that drive a page renderer, and the only ones the watchdog covers.
 *
 * An allow-list, not an exclusion list, because recovery is destructive: it
 * closes a tab or stops a browser. These six each carry a caller deadline sized
 * to real page work (a click 13s, everything else 65s), so a handler still
 * running inside one of them is wedged rather than slow. Tab inventory, cookie
 * and storage reads, downloads and the lifecycle routes keep exactly today's
 * behaviour -- their deadlines are short for cheap work, and a watchdog cut to
 * fit them would restart a healthy browser for being briefly slow.
 */
const WATCHED_PATHS = new Set(["/act", "/navigate", "/screenshot", "/pdf", "/snapshot", "/highlight"]);

function isWatchedPath(path: string): boolean {
  return WATCHED_PATHS.has(path);
}

function readBody(req: BrowserRequest): Record<string, unknown> {
  return req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

/** The action name the agent reads: the route, narrowed by the act/tab kind. */
function describeAction(path: string, req: BrowserRequest): string {
  const base = path.replace(/^\//, "") || "status";
  const body = readBody(req);
  const kind = firstString(body.kind, body.action);
  return kind ? `${base}:${kind}` : base;
}

function requestedTargetId(req: BrowserRequest): string | undefined {
  const body = readBody(req);
  return firstString(req.params.targetId, body.targetId, req.query.targetId);
}

function requestedProfileName(req: BrowserRequest): string | undefined {
  const body = readBody(req);
  return firstString(req.query.profile, body.profile);
}

function resolvePolicy(ctx: BrowserRouteContext): BrowserWatchdogPolicy {
  try {
    return ctx.state().resolved.watchdog ?? DEFAULT_BROWSER_WATCHDOG_POLICY;
  } catch {
    // No server state means no browser to watch; the handler's own error stands.
    return { ...DEFAULT_BROWSER_WATCHDOG_POLICY, enabled: false };
  }
}

/**
 * Imported lazily and on the cap path only. A static import would pull the
 * whole process-inventory graph -- and its chrome-mcp imports -- into every
 * suite and every caller that merely registers routes; three route and
 * lifecycle suites failed on their own partial chrome-mcp doubles when it did.
 */
async function readManagedBrowserPrivateBytes(): Promise<number | null> {
  const { readBrowserResourceDiagnostics } = await import("../resource-diagnostics.js");
  return readBrowserResourceDiagnostics().payload.processes.privateBytes;
}

/**
 * Close the wedged tab if we know which one it was, and stop the browser
 * otherwise or when closing the tab does not take. Both halves are bounded:
 * a browser that will not answer must not hold up its own repair.
 */
async function recoverProfile(
  req: BrowserRequest,
  ctx: BrowserRouteContext,
  targetId: string | undefined,
): Promise<BrowserWatchdogRecovery> {
  const profileCtx = getProfileContext(req, ctx);
  if ("error" in profileCtx) {
    return "none";
  }
  if (targetId) {
    const closed = await Promise.race([
      profileCtx.closeTab(targetId).then(
        () => true,
        () => false,
      ),
      new Promise<false>((resolve) => {
        const timer = setTimeout(() => resolve(false), Math.floor(BROWSER_WATCHDOG_RECOVERY_BUDGET_MS / 2));
        timer.unref?.();
      }),
    ]);
    if (closed) {
      return "tab-closed";
    }
  }
  try {
    const stopped = await profileCtx.stopRunningBrowser();
    return stopped.stopped ? "browser-restarted" : "none";
  } catch {
    return "none";
  }
}

/**
 * An abandoned handler can still finish later and write its answer. Once the
 * watchdog has answered the caller, its writes are dropped: on the HTTP path a
 * late write would be a headers-already-sent throw inside a floating promise.
 */
function guardResponse(res: BrowserResponse): { proxy: BrowserResponse; close: () => void } {
  let closed = false;
  const proxy: BrowserResponse = {
    status(code) {
      if (!closed) {
        res.status(code);
      }
      return proxy;
    },
    json(body) {
      if (!closed) {
        res.json(body);
      }
    },
  };
  return { proxy, close: () => (closed = true) };
}

function watchHandler(path: string, handler: BrowserRouteHandler, ctx: BrowserRouteContext): BrowserRouteHandler {
  return async (req: BrowserRequest, res: BrowserResponse) => {
    const policy = resolvePolicy(ctx);
    if (!policy.enabled) {
      await handler(req, res);
      return;
    }
    const targetId = requestedTargetId(req);
    const guarded = guardResponse(res);
    try {
      await runWatchedBrowserAction(
        {
          action: describeAction(path, req),
          profile: requestedProfileName(req),
          targetId,
          budgetMs: resolveWatchdogBudgetMs({ transportTimeoutMs: req.transportTimeoutMs, policy }),
          policy,
        },
        async () => await handler(req, guarded.proxy),
        {
          readManagedBrowserPrivateBytes,
          recover: async (request) => await recoverProfile(req, ctx, request.targetId),
          onEvent: (line) => log.warn(line),
        },
      );
    } catch (err) {
      if (err instanceof BrowserActionTimedOutError || err instanceof BrowserMemoryCapExceededError) {
        guarded.close();
        res.status(err.status).json({ error: err.message });
        return;
      }
      throw err;
    }
  };
}

/**
 * Wrap the registrar rather than the router, so one wiring covers every caller
 * of registerBrowserRoutes: the HTTP control server, the sandbox bridge and the
 * in-process dispatcher the browser tool uses.
 */
function withActionWatchdog(app: BrowserRouteRegistrar, ctx: BrowserRouteContext): BrowserRouteRegistrar {
  const wrap =
    (register: (path: string, handler: BrowserRouteHandler) => void) =>
    (path: string, handler: BrowserRouteHandler) => {
      register(path, isWatchedPath(path) ? watchHandler(path, handler, ctx) : handler);
    };
  return {
    get: wrap(app.get.bind(app)),
    post: wrap(app.post.bind(app)),
    delete: wrap(app.delete.bind(app)),
  };
}

/**
 * The relaunch a request performed because a config change asked for it
 * (#853), as the sentence its result carries, or null.
 */
function settingsRelaunchDuring(req: BrowserRequest, ctx: BrowserRouteContext, sinceMs: number): string | null {
  try {
    const current = ctx.state();
    const requested = requestedProfileName(req) ?? current.resolved.defaultProfile;
    const name = resolveProfile(current.resolved, requested)?.name ?? requested;
    const replaced = current.profiles.get(name)?.lastReplacedRunning;
    if (replaced?.cause !== "settings-changed" || replaced.atMs < sinceMs) {
      return null;
    }
    return describeSettingsRelaunch({ profileName: name, reason: replaced.reason });
  } catch {
    return null;
  }
}

/**
 * Every route's JSON result says so when the request relaunched the profile's
 * browser for a settings change, whatever the route, so the agent learns why
 * its tabs are gone from the call that closed them.
 */
function withRelaunchNotice(app: BrowserRouteRegistrar, ctx: BrowserRouteContext): BrowserRouteRegistrar {
  const wrap =
    (register: (path: string, handler: BrowserRouteHandler) => void) =>
    (path: string, handler: BrowserRouteHandler) => {
      register(path, async (req, res) => {
        const startedAtMs = Date.now();
        const noticed: BrowserResponse = {
          status(code) {
            res.status(code);
            return noticed;
          },
          json(body) {
            const notice = settingsRelaunchDuring(req, ctx, startedAtMs);
            res.json(
              notice && body && typeof body === "object" && !Array.isArray(body)
                ? { ...(body as Record<string, unknown>), browserRelaunched: notice }
                : body,
            );
          },
        };
        await handler(req, noticed);
      });
    };
  return {
    get: wrap(app.get.bind(app)),
    post: wrap(app.post.bind(app)),
    delete: wrap(app.delete.bind(app)),
  };
}

export function registerBrowserRoutes(app: BrowserRouteRegistrar, ctx: BrowserRouteContext) {
  const watched = withActionWatchdog(withRelaunchNotice(app, ctx), ctx);
  registerBrowserBasicRoutes(watched, ctx);
  registerBrowserTabRoutes(watched, ctx);
  registerBrowserAgentRoutes(watched, ctx);
}

export const __testing = { isWatchedPath, describeAction, withActionWatchdog, withRelaunchNotice };
