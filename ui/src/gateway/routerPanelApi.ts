/**
 * Gateway RPC wrappers for the isolated CLIProxyAPI Management UI (A-1128-06 Step 4).
 */

import type { GatewayClient } from "./client";

export const ROUTER_INSTANCE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** True only for CLIProxyAPI router providers that expose the isolated Management UI controls. */
export function isCliProxyRouterProviderId(providerId: string | undefined): boolean {
  return typeof providerId === "string" && providerId.trim().toLowerCase() === "cliproxy";
}

/** Top-level UI launch route that mints a one-time router sign-in code in a fresh tab. */
export function routerPanelLaunchPath(instanceId: string): string {
  return `/admin/routers/${encodeURIComponent(instanceId)}`;
}

export type RouterPanelUnavailableReason =
  | "not_found"
  | "not_router_provider"
  | "provider_disabled"
  | "missing_base_url"
  | "router_origin_not_configured"
  | "missing_management_key"
  | "management_key_invalid"
  | "vault_unavailable";

export interface RouterManagementKeySummary {
  id: string;
  name: string;
  title?: string;
}

export interface RouterPanelStatus {
  instanceId: string;
  supported: boolean;
  enabled: boolean;
  hasBaseUrl: boolean;
  routerOriginConfigured: boolean;
  routerOrigin?: string;
  managementKeyLinked: boolean;
  managementKeyItem?: RouterManagementKeySummary;
  pinnedSha256?: string;
  defaultPinnedSha256: readonly string[];
  ready: boolean;
  reason?: RouterPanelUnavailableReason;
  reasonDetail?: string;
  /** Links to the router's own Management Center and its priority list, built server-side from the stored address. */
  links?: RouterManagementLinks;
  /** The accounts behind the router, by the service each signs in to (router full integration S6). */
  accounts?: RouterAccountsView;
}

export type RouterAccountStatus = "active" | "cooling" | "blocked" | "needs-sign-in" | "disabled" | "error";

export type RouterAccountUsage = {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
};

export type RouterAccountView = {
  ref: string;
  label: string;
  status: RouterAccountStatus;
  retryAt?: number;
  /** The Arc account derived from it; absent when the router gives it no prefix ("not named yet"). */
  profileId?: string;
  /**
   * Without an Arc account: `unnamed` when Arc can name it (Name accounts), `unknown` when the router lists no plain
   * models for it, so Arc leaves it alone.
   */
  nameState?: "unnamed" | "unknown";
  usage?: RouterAccountUsage;
};

export type RouterUpstreamView = {
  id: string;
  company: string;
  kind: string;
  label: string;
  plan?: string;
  source: string;
  modelCount: number;
  accounts: RouterAccountView[];
};

export type RouterAccountsView = {
  usageDays: number;
  upstreams: RouterUpstreamView[];
};

export interface RouterManagementLinks {
  management: string;
  priorityList: string;
}

/** A link from the server is shown only when it is http(s) and ends at the router's own Management Center page. */
export function isRouterManagementLink(url: string | undefined, hash: "" | "#/routing"): url is string {
  if (typeof url !== "string") {
    return false;
  }
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      parsed.pathname.endsWith("/management.html") &&
      parsed.hash === hash
    );
  } catch {
    return false;
  }
}

export interface RouterPanelSigninResult {
  url: string;
  expiresAt: number;
  routerOrigin: string;
}

export type RouterPanelGateway = Pick<GatewayClient, "request">;

async function requestOrThrow<T>(
  gateway: RouterPanelGateway,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  const response = await gateway.request(method, params);
  if (!response?.ok || response.payload === undefined) {
    const message =
      typeof response?.error?.message === "string" && response.error.message.trim()
        ? response.error.message.trim()
        : `${method} failed`;
    throw new Error(message);
  }
  return response.payload as T;
}

/** Verifies the minted sign-in URL is a valid http(s) URL on the isolated router origin for `instanceId`. */
export function isValidRouterSigninUrl(url: string, routerOrigin: string, instanceId: string): boolean {
  try {
    const parsedUrl = new URL(url);
    const parsedOrigin = new URL(routerOrigin);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return false;
    }
    if (parsedUrl.origin !== parsedOrigin.origin) {
      return false;
    }
    if (parsedUrl.pathname !== `/__router__/${instanceId}/signin`) {
      return false;
    }
    const code = parsedUrl.searchParams.get("code") ?? "";
    return /^[A-Za-z0-9_-]{43}$/.test(code);
  } catch {
    return false;
  }
}

export async function getRouterPanelStatus(
  gateway: RouterPanelGateway,
  instanceId: string,
): Promise<RouterPanelStatus> {
  return requestOrThrow<RouterPanelStatus>(gateway, "routers.panel.status", { instanceId });
}

export async function setRouterPanelManagementKey(
  gateway: RouterPanelGateway,
  params: { instanceId: string; vaultItemId: string; pinnedSha256?: string | null },
): Promise<RouterPanelStatus> {
  return requestOrThrow<RouterPanelStatus>(gateway, "routers.panel.setManagementKey", params);
}

export async function clearRouterPanelManagementKey(
  gateway: RouterPanelGateway,
  instanceId: string,
): Promise<RouterPanelStatus> {
  return requestOrThrow<RouterPanelStatus>(gateway, "routers.panel.clearManagementKey", { instanceId });
}

export async function mintRouterPanelSignin(
  gateway: RouterPanelGateway,
  instanceId: string,
): Promise<RouterPanelSigninResult> {
  const result = await requestOrThrow<RouterPanelSigninResult>(gateway, "routers.panel.signin", { instanceId });
  if (!isValidRouterSigninUrl(result.url, result.routerOrigin, instanceId)) {
    throw new Error("Gateway returned an invalid router sign-in URL.");
  }
  return result;
}

/**
 * What a naming run did (runtime `RouterNamingResult`), flat: ui/ has strictNullChecks off, so a union on `ok` would
 * not narrow. With `ok`, the name lists; without, `code` and `message`.
 */
export type RouterNamingResult = {
  ok: boolean;
  named?: Array<{ ref: string; prefix: string }>;
  unverified?: Array<{ ref: string; prefix: string }>;
  skipped?: Array<{ ref: string; reason: string }>;
  unknown?: string[];
  code?: string;
  message?: string;
  leftNamed?: Array<{ ref: string; prefix: string }>;
};

/** Arc names the router's unnamed accounts (A-1201-12); the caller's dialog is the operator's confirm. */
export async function nameRouterPanelAccounts(
  gateway: RouterPanelGateway,
  instanceId: string,
): Promise<{ naming: RouterNamingResult; status: RouterPanelStatus }> {
  return requestOrThrow<{ naming: RouterNamingResult; status: RouterPanelStatus }>(
    gateway,
    "routers.panel.nameAccounts",
    { instanceId },
  );
}
