import { SsrFBlockedError } from "../infra/net/ssrf.js";
import { InvalidBrowserNavigationUrlError } from "./navigation-guard.js";

export class BrowserError extends Error {
  status: number;

  constructor(message: string, status = 500, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.status = status;
  }
}

export class BrowserValidationError extends BrowserError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 400, options);
  }
}

export class BrowserConfigurationError extends BrowserError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 400, options);
  }
}

export class BrowserTargetAmbiguousError extends BrowserError {
  constructor(message = "ambiguous target id prefix", options?: ErrorOptions) {
    super(message, 409, options);
  }
}

export class BrowserTabNotFoundError extends BrowserError {
  constructor(message = "tab not found", options?: ErrorOptions) {
    super(message, 404, options);
  }
}

/** A page whose renderer stops answering CDP; the browser itself is fine. */
export class BrowserTargetUnresponsiveError extends BrowserError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 504, options);
  }
}

const OPEN_TABS_LISTED = 8;

function secondsAgo(atMs: number, nowMs: number): string {
  return `${Math.max(0, Math.round((nowMs - atMs) / 1000))}s ago`;
}

export function describeOpenTabs(tabs: ReadonlyArray<{ targetId: string; url?: string }>, label = "Open tabs"): string {
  if (tabs.length === 0) {
    return `${label}: none.`;
  }
  const listed = tabs
    .slice(0, OPEN_TABS_LISTED)
    .map((tab) => (tab.url ? `${tab.targetId} ${tab.url}` : tab.targetId))
    .join("; ");
  const more = tabs.length > OPEN_TABS_LISTED ? ` (+${tabs.length - OPEN_TABS_LISTED} more)` : "";
  return `${label}: ${listed}${more}.`;
}

/**
 * The "tab not found" an agent can act on (#625): which id, what is open, and
 * whether the runtime itself just replaced the browser that held it. Keeps the
 * "tab not found" prefix that callers match on.
 */
export function describeTabNotFound(params: {
  targetId: string;
  tabs: ReadonlyArray<{ targetId: string; url?: string }>;
  replacedBrowser?: { atMs: number; reason: string; cause?: "unresponsive" | "settings-changed" } | null;
  /** `tabs` are the calling chat's own, not every open one. */
  ownTabsOnly?: boolean;
  frameOf?: {
    targetId: string;
    type: string;
    url: string;
    parentId?: string;
    parentUrl?: string;
  } | null;
  nowMs?: number;
}): string {
  const nowMs = params.nowMs ?? Date.now();
  const parts = [`tab not found: "${params.targetId}" is not an open tab in this profile.`];
  if (params.frameOf) {
    const what = `${params.frameOf.type} (${params.frameOf.url || "no url"})`;
    parts.push(
      params.frameOf.parentId
        ? `It is an ${what} inside tab ${params.frameOf.parentId}${params.frameOf.parentUrl ? ` ${params.frameOf.parentUrl}` : ""}; snapshot that tab instead, its frames are part of the snapshot.`
        : `It is a ${what} target, not a tab; snapshot the tab that contains it instead.`,
    );
  }
  if (params.replacedBrowser) {
    const when = secondsAgo(params.replacedBrowser.atMs, nowMs);
    parts.push(
      params.replacedBrowser.cause === "settings-changed"
        ? `The browser was restarted ${when} because its settings changed (${params.replacedBrowser.reason}), so every tab it held is gone; open the page again.`
        : `The browser stopped answering and was restarted ${when} (${params.replacedBrowser.reason}), so every tab it held is gone; open the page again.`,
    );
  }
  parts.push(describeOpenTabs(params.tabs, params.ownTabsOnly ? "This chat's open tabs" : undefined));
  return parts.join(" ");
}

/**
 * A tab the browser lists but the automation connection holds no page for:
 * it is open, so "not an open tab" would be false, yet nothing can run on it.
 */
export function describeUnreachableTab(params: {
  targetId: string;
  url?: string;
  tabs: ReadonlyArray<{ targetId: string; url?: string }>;
}): string {
  const where = params.url ? ` (${params.url})` : "";
  return (
    `tab not found: "${params.targetId}"${where} is open in the browser, but the automation connection holds no page for it, ` +
    `so nothing can run on it from here. Close it and open the page again, or use another tab. ${describeOpenTabs(params.tabs)}`
  );
}

/** The refusal when the browser would not list its tabs either. */
export function describeTabNotFoundUnlisted(params: { targetId: string }): string {
  return (
    `tab not found: "${params.targetId}" is not a page this browser connection holds, and the browser did not list its tabs. ` +
    "List them (action tabs) and pass one of those ids."
  );
}

/** A tab addressed by its position in the list rather than its id. */
export function describeTabIndexNotFound(params: {
  index: number | undefined;
  tabs: ReadonlyArray<{ targetId: string; url?: string }>;
}): string {
  const asked = params.index === undefined ? "there is no tab to use" : `there is no tab at index ${params.index}`;
  const range = params.tabs.length > 0 ? ` (indexes run from 0 to ${params.tabs.length - 1})` : "";
  return `tab not found: ${asked}${range}. ${describeOpenTabs(params.tabs)}`;
}

/** The same refusal when a recovery closed the page because it stopped answering. */
export function describeRecoveryClosedTab(params: {
  targetId: string;
  url: string;
  atMs: number;
  nowMs?: number;
}): string {
  const nowMs = params.nowMs ?? Date.now();
  const page = params.url ? `${params.url} (${params.targetId})` : params.targetId;
  return (
    `tab not found: page ${page} stopped answering and was closed by the browser's recovery ${secondsAgo(params.atMs, nowMs)}. ` +
    "Open it again and retry; if it hangs again, the page is too heavy for this instance."
  );
}

/** A page that will not answer the raw CDP snapshot/screenshot path. */
export function describeUnresponsivePage(params: { pageLabel: string; waitedMs: number; step: string }): string {
  const seconds = Math.round(params.waitedMs / 1000);
  return (
    `page ${params.pageLabel} is not answering: its renderer gave no reply to ${params.step} within ${seconds}s. ` +
    'Reload or close that tab (browser action "close" with its targetId) and retry; a page that keeps hanging is too heavy for this instance.'
  );
}

/**
 * A browser the profile's own ProcessSingleton lock proves is ours, whose CDP
 * websocket has stopped answering and which would not stop when asked (#737).
 * Never says "not by Player One" and never sends the operator to reset-profile: the
 * profile data is not what is wrong, one wedged process is.
 */
export function describeManagedUnhealthyBrowser(params: {
  profileName: string;
  cdpPort: number;
  pid: number;
  /** What went silent: the websocket alone, or the whole devtools endpoint. */
  silent?: "websocket" | "endpoint";
}): string {
  return (
    `Browser for profile "${params.profileName}" is managed by Arc (pid ${params.pid} on this host, named by the ` +
    `profile's SingletonLock) but its CDP ${params.silent ?? "websocket"} on port ${params.cdpPort} is unresponsive and the process did not ` +
    `stop when asked. state=managed-unhealthy. Stop pid ${params.pid} on this host and retry; the profile data is ` +
    "not at fault, so do not reset the profile."
  );
}

export class BrowserTargetOwnedByAnotherSessionError extends BrowserError {
  constructor(
    message = [
      "that tab belongs to another chat.",
      "Open your own tab, or omit targetId to use this chat's own tab.",
      "If the operator wants this chat to take that page over, ask them first, then claim it with",
      'browser({action:"claim", targetId:"..."}) -- claiming takes the tab away from the chat using it.',
    ].join(" "),
    options?: ErrorOptions,
  ) {
    super(message, 409, options);
  }
}

export class BrowserProfileNotFoundError extends BrowserError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 404, options);
  }
}

export class BrowserConflictError extends BrowserError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 409, options);
  }
}

export class BrowserResetUnsupportedError extends BrowserError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 400, options);
  }
}

export class BrowserProfileUnavailableError extends BrowserError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 409, options);
  }
}

export class BrowserResourceExhaustedError extends BrowserError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 507, options);
  }
}

export function toBrowserErrorResponse(err: unknown): {
  status: number;
  message: string;
} | null {
  if (err instanceof BrowserError) {
    return { status: err.status, message: err.message };
  }
  if (err instanceof SsrFBlockedError) {
    return { status: 400, message: err.message };
  }
  if (
    err instanceof InvalidBrowserNavigationUrlError ||
    (err instanceof Error && err.name === "InvalidBrowserNavigationUrlError")
  ) {
    return { status: 400, message: err.message };
  }
  return null;
}

/**
 * The line a call's result carries when the call itself relaunched the
 * profile's browser because a config change asked for it (#853).
 */
export function describeSettingsRelaunch(params: { profileName: string; reason: string }): string {
  return (
    `The browser for profile "${params.profileName}" was restarted before this call because its settings changed ` +
    `(${params.reason}). Logins are kept; tabs from before the restart are gone, so open the page again.`
  );
}
