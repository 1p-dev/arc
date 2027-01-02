import type { CdpRelayEndpoint } from "../../browser/cdp-relay/endpoint.js";
import { getCdpRelayEndpointForNode } from "../../browser/cdp-relay/registry.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

/**
 * Tracks which Sidekick browser nodes currently hold snapshot aria refs minted
 * over a live CDP relay attachment (T-b9f0005e4819 / A-1126-32).
 *
 * A selector-scoped snapshot (`GET /snapshot?selector=...`) is refused by the
 * Sidekick extension with `SIDEKICK_UNKNOWN_COMMAND` and escalated to the CDP
 * relay, whose Playwright session takes the tab's debugger and mints the aria
 * refs (`e1`, `e7`, ...). Because the extension's Playwright and the CDP relay
 * are separate attachments sharing one tab debugger, sending a follow-up ref
 * action (`POST /act`, `POST /screenshot`, `POST /cover`) to `browser.proxy`
 * makes the extension steal the debugger back and immediately refuse the ref
 * with `SIDEKICK_STALE_ELEMENT`.
 *
 * Recording the live relay endpoint that took the snapshot lets follow-up
 * ref-bearing requests from the same chat and tab stay on that relay until a
 * page-attaching proxy call reclaims the tab or the relay closes.
 */

export type RelaySnapshotRefOwner = {
  endpoint: CdpRelayEndpoint;
  tabId?: number;
  sessionKey: string;
};

type RelaySnapshotRefsState = {
  byNodeId: Map<string, RelaySnapshotRefOwner>;
};

const RELAY_SNAPSHOT_REFS_KEY = Symbol.for("player-one.browser-tool.relay-snapshot-refs");

function relaySnapshotRefsState(): RelaySnapshotRefsState {
  return resolveGlobalSingleton(RELAY_SNAPSHOT_REFS_KEY, () => ({
    byNodeId: new Map<string, RelaySnapshotRefOwner>(),
  }));
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function actBodyUsesRefs(body: Record<string, unknown>): boolean {
  if (hasNonEmptyString(body.ref) || hasNonEmptyString(body.startRef) || hasNonEmptyString(body.endRef)) {
    return true;
  }
  if (body.kind === "fill" && Array.isArray(body.fields)) {
    return body.fields.some((field) => {
      const record = asRecord(field);
      return Boolean(record && hasNonEmptyString(record.ref));
    });
  }
  if (body.kind === "batch" && Array.isArray(body.actions)) {
    return body.actions.some((action) => {
      const record = asRecord(action);
      return Boolean(record && actBodyUsesRefs(record));
    });
  }
  return false;
}

/** Whether a browser route request targets elements using snapshot aria refs. */
export function requestUsesSnapshotRefs(request: { method: string; path: string; body?: unknown }): boolean {
  if (request.method.toUpperCase() !== "POST") {
    return false;
  }
  const body = asRecord(request.body);
  if (!body) {
    return false;
  }
  if (request.path === "/act") {
    return actBodyUsesRefs(body);
  }
  if (request.path === "/screenshot" || request.path === "/cover") {
    return hasNonEmptyString(body.ref);
  }
  if (request.path === "/hooks/file-chooser") {
    return hasNonEmptyString(body.ref) || hasNonEmptyString(body.inputRef);
  }
  return false;
}

/**
 * Whether a request should stay on a chat's live CDP relay for the same tab
 * while that relay holds its snapshot refs (ref-bearing calls plus ref-free
 * page-attaching calls other than fresh snapshots, navigations, and tab close).
 */
export function shouldReuseLiveRelayForRequest(request: { method: string; path: string; body?: unknown }): boolean {
  if (requestUsesSnapshotRefs(request)) {
    return true;
  }
  if (request.method.toUpperCase() !== "POST") {
    return false;
  }
  if (request.path === "/screenshot" || request.path === "/quiet" || request.path === "/cover") {
    return true;
  }
  if (request.path === "/act") {
    const body = asRecord(request.body);
    return body?.kind !== "close";
  }
  return false;
}

/**
 * Whether a `browser.proxy` route attaches Sidekick's extension Playwright to
 * the tab (taking the debugger back from any live CDP relay). Status and tab
 * management routes (`GET /`, `GET /tabs`, `/tabs/*`) do not attach.
 */
export function proxyRequestAttachesPage(request: { method: string; path: string; body?: unknown }): boolean {
  const method = request.method.toUpperCase();
  if (method === "GET" && request.path === "/snapshot") {
    return true;
  }
  if (method !== "POST") {
    return false;
  }
  if (
    request.path === "/screenshot" ||
    request.path === "/navigate" ||
    request.path === "/cover" ||
    request.path === "/quiet"
  ) {
    return true;
  }
  if (request.path === "/act") {
    const body = asRecord(request.body);
    return body?.kind !== "close";
  }
  return false;
}

/** Record that `endpoint` owns the latest snapshot refs on `nodeId` for `sessionKey`. */
export function noteRelaySnapshotRefs(params: {
  nodeId: string;
  endpoint: CdpRelayEndpoint;
  sessionKey?: string;
}): void {
  relaySnapshotRefsState().byNodeId.set(params.nodeId, {
    endpoint: params.endpoint,
    tabId: params.endpoint.tabId,
    sessionKey: params.sessionKey?.trim() ?? "",
  });
}

/** Drop recorded relay snapshot ref ownership for `nodeId`. */
export function clearRelaySnapshotRefs(nodeId: string): void {
  relaySnapshotRefsState().byNodeId.delete(nodeId);
}

/**
 * Whether `nodeId` has a live CDP relay endpoint that still holds the snapshot
 * refs for this chat and tab. Drops stale entries whose endpoint has closed or
 * been replaced.
 */
export function hasLiveRelaySnapshotRefs(params: {
  nodeId: string;
  tabId?: number;
  requireTabId?: boolean;
  sessionKey?: string;
  getLiveEndpoint?: (nodeId: string) => CdpRelayEndpoint | undefined;
}): boolean {
  const state = relaySnapshotRefsState();
  const entry = state.byNodeId.get(params.nodeId);
  if (!entry) {
    return false;
  }
  const live = (params.getLiveEndpoint ?? getCdpRelayEndpointForNode)(params.nodeId);
  if (!live || live.closed || live !== entry.endpoint) {
    state.byNodeId.delete(params.nodeId);
    return false;
  }
  if (entry.sessionKey !== (params.sessionKey?.trim() ?? "")) {
    return false;
  }
  if (params.requireTabId) {
    return params.tabId !== undefined && entry.tabId !== undefined && params.tabId === entry.tabId;
  }
  if (params.tabId !== undefined && entry.tabId !== undefined && params.tabId !== entry.tabId) {
    return false;
  }
  return true;
}

export function resetRelaySnapshotRefsForTests(): void {
  relaySnapshotRefsState().byNodeId.clear();
}
