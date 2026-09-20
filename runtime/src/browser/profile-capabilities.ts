import type { ResolvedBrowserProfile } from "./config.js";
import { isCdpRelayProfileName } from "./relay-profiles.js";

export type BrowserProfileMode = "local-managed" | "local-existing-session" | "remote-cdp" | "cdp-relay";

export type BrowserProfileCapabilities = {
  mode: BrowserProfileMode;
  isRemote: boolean;
  /** Profile uses the Chrome DevTools MCP server (existing-session driver). */
  usesChromeMcp: boolean;
  usesPersistentPlaywright: boolean;
  /**
   * Whether "is this browser answering?" is settled by HTTP alone.
   *
   * Everything else proves it with a `Browser.getVersion` over a fresh CDP
   * websocket, which needs a client slot. A relay endpoint serves exactly one
   * CDP client at a time (two would cross each other's replies), so that probe
   * is refused for as long as the agent's own Playwright is driving the tab and
   * would report a healthy browser as gone. The relay's `/json/version` stops
   * answering the moment the attachment ends, so HTTP is the exact signal there.
   */
  readinessIsHttpOnly: boolean;
  supportsPerTabWs: boolean;
  supportsJsonTabEndpoints: boolean;
  supportsReset: boolean;
  supportsManagedTabLimit: boolean;
};

export function getBrowserProfileCapabilities(profile: ResolvedBrowserProfile): BrowserProfileCapabilities {
  if (profile.driver === "existing-session") {
    return {
      mode: "local-existing-session",
      isRemote: false,
      usesChromeMcp: true,
      usesPersistentPlaywright: false,
      readinessIsHttpOnly: false,
      supportsPerTabWs: false,
      supportsJsonTabEndpoints: false,
      supportsReset: false,
      supportsManagedTabLimit: false,
    };
  }

  // A person's own browser, reached through the CDP relay this runtime serves
  // for it. Loopback, because the endpoint is ours; a browser we do not own,
  // because it is theirs. Everything below is the remote-CDP row for that
  // second reason: there is no per-tab socket to hand out (the relay serves one
  // attachment, not a target list with sockets on it), no `/json` endpoints
  // beyond that list, no user-data directory of ours to reset, and no managed
  // tab limit to enforce on tabs the person opened.
  if (isCdpRelayProfileName(profile.name)) {
    return {
      mode: "cdp-relay",
      isRemote: false,
      usesChromeMcp: false,
      // The relay's own `/json/list` is the tab list, and it carries the tab's
      // real target id. Playwright cannot answer that question here: asking a
      // page for its own id means attaching a second session to it, which a
      // tab-scoped attachment has no way to give (`cdp-relay/shims.ts`).
      usesPersistentPlaywright: false,
      readinessIsHttpOnly: true,
      // That list carries no `webSocketDebuggerUrl`, because there is no
      // page-scoped socket behind a relay. Everything therefore goes through
      // the one Playwright connection, which is the point.
      supportsPerTabWs: false,
      supportsJsonTabEndpoints: true,
      supportsReset: false,
      supportsManagedTabLimit: false,
    };
  }

  if (!profile.cdpIsLoopback) {
    return {
      mode: "remote-cdp",
      isRemote: true,
      usesChromeMcp: false,
      usesPersistentPlaywright: true,
      readinessIsHttpOnly: false,
      supportsPerTabWs: false,
      supportsJsonTabEndpoints: false,
      supportsReset: false,
      supportsManagedTabLimit: false,
    };
  }

  return {
    mode: "local-managed",
    isRemote: false,
    usesChromeMcp: false,
    usesPersistentPlaywright: false,
    readinessIsHttpOnly: false,
    supportsPerTabWs: true,
    supportsJsonTabEndpoints: true,
    supportsReset: true,
    supportsManagedTabLimit: true,
  };
}

export function resolveDefaultSnapshotFormat(params: {
  profile: ResolvedBrowserProfile;
  hasPlaywright: boolean;
  explicitFormat?: "ai" | "aria";
  mode?: "efficient";
}): "ai" | "aria" {
  if (params.explicitFormat) {
    return params.explicitFormat;
  }
  if (params.mode === "efficient") {
    return "ai";
  }

  const capabilities = getBrowserProfileCapabilities(params.profile);
  if (capabilities.mode === "local-existing-session") {
    return "ai";
  }

  return params.hasPlaywright ? "ai" : "aria";
}

export function shouldUsePlaywrightForScreenshot(params: {
  profile: ResolvedBrowserProfile;
  wsUrl?: string;
  ref?: string;
  element?: string;
}): boolean {
  return !params.wsUrl || Boolean(params.ref) || Boolean(params.element);
}

export function shouldUsePlaywrightForAriaSnapshot(params: {
  profile: ResolvedBrowserProfile;
  wsUrl?: string;
}): boolean {
  return !params.wsUrl;
}
