/**
 * Adding and removing a client key on a CLIProxyAPI router with its management key (`providers` action=connect_router,
 * T-ed83194ae649): the one write Arc makes to a router's config. Arc makes the client key itself, so nobody types it.
 *
 * - The key goes to the router root alone: https, or http to a loopback address; no credentials, query or fragment.
 *   A redirect is an error, never followed. This is the rule the cliproxy plugin's own management reads keep.
 * - The management key is read from the Vault here, server-side, and goes nowhere but the router root: the agent tool
 *   hands over the item's id, never the value.
 * - Every request goes through `guardRouterManagementFetch`, so a management key the router refused recently sends
 *   nothing.
 * - The client key travels in a request body only, never in a URL: CLIProxyAPI's `DELETE ?value=` would put it there,
 *   so a removal finds the entry's index server-side and deletes by index. The list the router answers with holds
 *   every client key; it is read here and never returned.
 * - Routes (CLIProxyAPI v8.0.52, `config_lists.go`): `PATCH /v0/management/api-keys {"old": V, "new": V}` replaces a
 *   matching entry or appends one, so adding is idempotent; `GET` lists them; `DELETE ?index=N` removes one. A rotation
 *   adds the new key beside the old one and removes the old one last; the list holds both in between.
 */

import { forgetRouterKeyRotation } from "../../agents/providers/router-key-rotation.js";
import { sleepWithAbort } from "../../infra/backoff.js";
import { readRouterMintedClientKey } from "../../vault/provider-credentials.js";
import { isLoopbackHost } from "../net.js";
import { normalizeRouterUpstreamRootUrl } from "./config.js";
import { guardRouterManagementFetch } from "./management-hold.js";
import { readRouterManagementKeySecret, type RouterVaultReadResult } from "./vault-key.js";

/** The Vault's audit line for the management-key read behind a client-key write. */
export const CLIENT_KEY_WRITE_READ_PURPOSE = "add or remove a client key Arc made on the router";

const API_KEYS_PATH = "/v0/management/api-keys";
const MODELS_PATH = "/v1/models";
const ROOT_REFUSED = "the router address must be https, or http to this computer, with nothing but a path in it";
const REQUEST_TIMEOUT_MS = 15_000;
/** Retry gaps for `verifyRouterClientKey` (5 attempts over ~10 s while an async router reload settles). */
export const CLIENT_KEY_VERIFY_RETRY_DELAYS_MS: readonly number[] = [500, 1_500, 3_000, 5_000];

export type RouterClientKeyResult = { ok: true } | { ok: false; message: string };

export type RouterClientKeyParams = {
  /** The provider row id, for the management-key hold. */
  provider: string;
  /** The router root (`normalizeRouterUpstreamRootUrl`). */
  routerRoot: string;
  /** The Vault item holding the management key: read here, server-side, and sent to the router root alone. */
  managementKeyItemId: string;
  clientKey: string;
  fetchFn?: typeof fetch;
  readManagementKey?: (itemId: string) => Promise<RouterVaultReadResult>;
};

async function managementKeyOf(
  params: Pick<RouterClientKeyParams, "managementKeyItemId" | "readManagementKey">,
): Promise<string | { ok: false; message: string }> {
  const read = await (
    params.readManagementKey ??
    ((itemId: string) => readRouterManagementKeySecret(itemId, { purpose: CLIENT_KEY_WRITE_READ_PURPOSE }))
  )(params.managementKeyItemId);
  return read.ok ? read.secret : { ok: false, message: `the management key could not be read (${read.message})` };
}

/** The root a management write may go to, or undefined: https, or http to a loopback address, nothing else in it. */
export function routerManagementWriteRoot(routerRoot: string | undefined): URL | undefined {
  if (typeof routerRoot !== "string" || !routerRoot.trim()) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(routerRoot.trim());
  } catch {
    return undefined;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return undefined;
  }
  const secure = parsed.protocol === "https:";
  const local = parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  if (!secure && !local) {
    return undefined;
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/u, "");
  return parsed;
}

async function managementRequest(
  params: Pick<RouterClientKeyParams, "provider" | "routerRoot" | "fetchFn">,
  managementKey: string,
  request: { method: "GET" | "PATCH" | "DELETE"; index?: number; body?: Record<string, string> },
): Promise<Response | string> {
  const root = routerManagementWriteRoot(params.routerRoot);
  if (!root) {
    return ROOT_REFUSED;
  }
  const url = new URL(root.href);
  url.pathname = `${root.pathname.replace(/\/+$/u, "")}${API_KEYS_PATH}`;
  if (request.index !== undefined) {
    url.searchParams.set("index", String(request.index));
  }
  if (url.origin !== root.origin) {
    return "the management request left the router's origin";
  }
  const { fetchFn } = guardRouterManagementFetch({
    provider: params.provider,
    managementKey,
    fetchFn: params.fetchFn ?? fetch,
  });
  try {
    const res = await fetchFn(url.href, {
      method: request.method,
      headers: {
        Authorization: `Bearer ${managementKey}`,
        Accept: "application/json",
        ...(request.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(request.body ? { body: JSON.stringify(request.body) } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => {});
      return "the router answered with a redirect";
    }
    return res;
  } catch (error) {
    return `the router could not be reached (${error instanceof Error ? error.name : "error"})`;
  }
}

function refusal(res: Response, what: string): string {
  if (res.status === 401 || res.status === 403) {
    return `the router refused the management key (HTTP ${res.status}) when Arc tried to ${what}`;
  }
  if (res.status === 404) {
    return `the router has no management API at that address (HTTP 404) when Arc tried to ${what}; is remote management on?`;
  }
  return `the router answered HTTP ${res.status} when Arc tried to ${what}`;
}

/** Add `clientKey` to the router's client keys (idempotent). */
export async function addRouterClientKey(params: RouterClientKeyParams): Promise<RouterClientKeyResult> {
  // An address that can't take the key is refused before the Vault is read (review-750 P3-6).
  if (!routerManagementWriteRoot(params.routerRoot)) {
    return { ok: false, message: ROOT_REFUSED };
  }
  const managementKey = await managementKeyOf(params);
  if (typeof managementKey !== "string") {
    return managementKey;
  }
  const res = await managementRequest(params, managementKey, {
    method: "PATCH",
    body: { old: params.clientKey, new: params.clientKey },
  });
  if (typeof res === "string") {
    return { ok: false, message: res };
  }
  if (!res.ok) {
    return { ok: false, message: refusal(res, "add the client key") };
  }
  return { ok: true };
}

export type RotatedRouterClientKeyParams = Omit<RouterClientKeyParams, "clientKey"> & {
  oldClientKey: string;
  newClientKey: string;
};

export type RotatedRouterClientKeyResult = { ok: true; oldKeyPresent: boolean } | { ok: false; message: string };

/**
 * The first half of a rotation: add `newClientKey` beside `oldClientKey`, leaving the old key where it is
 * (`PATCH {"old": new, "new": new}`, which appends a key not yet listed). The old key is removed only once Arc sends
 * the new one everywhere (`removeRouterClientKey`), so no request is refused in between (T-1206: replacing in place cut
 * every router account for two minutes on 6 Dec 2026).
 * Reads the client-key list first (`GET`) so the caller knows whether `oldClientKey` was there at all: an operator may
 * have removed a leaked key in CLIProxyAPI's panel, and then a failed rotation must never put it back (review-829 P2-2).
 */
export async function addRotatedRouterClientKey(
  params: RotatedRouterClientKeyParams,
): Promise<RotatedRouterClientKeyResult> {
  if (!routerManagementWriteRoot(params.routerRoot)) {
    return { ok: false, message: ROOT_REFUSED };
  }
  const oldKey = params.oldClientKey.trim();
  const newKey = params.newClientKey.trim();
  if (!oldKey || !newKey) {
    return { ok: false, message: "rotating the client key needs both the existing key and the new key" };
  }
  if (oldKey === newKey) {
    return { ok: false, message: "the new client key is the existing key" };
  }
  const managementKey = await managementKeyOf(params);
  if (typeof managementKey !== "string") {
    return managementKey;
  }
  const listed = await managementRequest(params, managementKey, { method: "GET" });
  if (typeof listed === "string") {
    return { ok: false, message: listed };
  }
  if (!listed.ok) {
    return { ok: false, message: refusal(listed, "read the client keys") };
  }
  const listBody = (await listed.json().catch(() => undefined)) as { "api-keys"?: unknown } | undefined;
  const keys = Array.isArray(listBody?.["api-keys"]) ? listBody["api-keys"] : undefined;
  if (!keys) {
    return { ok: false, message: "the router's client-key list was not in the form Arc reads" };
  }
  const oldKeyPresent = keys.some((entry) => typeof entry === "string" && entry.trim() === oldKey);
  const res = await managementRequest(params, managementKey, {
    method: "PATCH",
    body: { old: newKey, new: newKey },
  });
  if (typeof res === "string") {
    return { ok: false, message: res };
  }
  if (!res.ok) {
    return { ok: false, message: refusal(res, "add the new client key") };
  }
  return { ok: true, oldKeyPresent };
}

export type RouterClientKeyLeftover = {
  label: string;
  message: string;
};

/**
 * Best-effort removal of Arc-minted client keys from a CLIProxyAPI router before disconnect deletes their Vault items
 * (T-ca59d142d96f). Never throws and never blocks local disconnect: any failure is returned as a clear non-secret
 * leftover note so the operator knows to remove the unused key in CLIProxyAPI.
 */
export async function removeRouterMintedClientKeysOnDisconnect(
  params: {
    provider: string;
    labels: readonly string[];
    routerRoot: string | undefined;
    managementKeyItemId: string | undefined;
  },
  deps: {
    readMintedKey?: typeof readRouterMintedClientKey;
    removeKey?: typeof removeRouterClientKey;
    fetchFn?: typeof fetch;
    readManagementKey?: (itemId: string) => Promise<RouterVaultReadResult>;
  } = {},
): Promise<RouterClientKeyLeftover[]> {
  const provider = params.provider.trim().toLowerCase();
  // The connection goes: nothing it rotated is swapped any more, and its current key leaves this process's memory.
  for (const raw of params.labels) {
    forgetRouterKeyRotation(`${provider}:${raw.trim().toLowerCase() || "default"}`);
  }
  const routerRoot = normalizeRouterUpstreamRootUrl(params.routerRoot);
  const managementKeyItemId = params.managementKeyItemId?.trim();
  if (!provider || !routerRoot || !managementKeyItemId || params.labels.length === 0) {
    return [];
  }
  const uniqueLabels = [...new Set(params.labels.map((raw) => raw.trim().toLowerCase() || "default"))];
  const readMinted = deps.readMintedKey ?? readRouterMintedClientKey;
  const removeKey = deps.removeKey ?? removeRouterClientKey;
  const leftovers: RouterClientKeyLeftover[] = [];
  for (const label of uniqueLabels) {
    let read: Awaited<ReturnType<typeof readRouterMintedClientKey>>;
    try {
      read = await readMinted({ provider, label });
    } catch (error) {
      leftovers.push({ label, message: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (!read.ok) {
      if (read.reason === "not_found") {
        continue;
      }
      leftovers.push({ label, message: read.message });
      continue;
    }
    const boundRoot = normalizeRouterUpstreamRootUrl(read.boundEndpoint);
    if (boundRoot !== routerRoot) {
      leftovers.push({
        label,
        message: `the minted key is bound to ${boundRoot ?? read.boundEndpoint}, not ${routerRoot}`,
      });
      continue;
    }
    const removed = await removeKey({
      provider,
      routerRoot,
      managementKeyItemId,
      clientKey: read.value,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
      ...(deps.readManagementKey ? { readManagementKey: deps.readManagementKey } : {}),
    });
    if (!removed.ok) {
      leftovers.push({ label, message: removed.message });
    }
  }
  return leftovers;
}

/** Remove `clientKey` from the router's client keys, by its index; a key that is not there is already removed. */
export async function removeRouterClientKey(params: RouterClientKeyParams): Promise<RouterClientKeyResult> {
  // An address that can't take the key is refused before the Vault is read (review-750 P3-6).
  if (!routerManagementWriteRoot(params.routerRoot)) {
    return { ok: false, message: ROOT_REFUSED };
  }
  const managementKey = await managementKeyOf(params);
  if (typeof managementKey !== "string") {
    return managementKey;
  }
  const listed = await managementRequest(params, managementKey, { method: "GET" });
  if (typeof listed === "string") {
    return { ok: false, message: listed };
  }
  if (!listed.ok) {
    return { ok: false, message: refusal(listed, "read the client keys") };
  }
  const body = (await listed.json().catch(() => undefined)) as { "api-keys"?: unknown } | undefined;
  const keys = Array.isArray(body?.["api-keys"]) ? body["api-keys"] : undefined;
  if (!keys) {
    return { ok: false, message: "the router's client-key list was not in the form Arc reads" };
  }
  const index = keys.findIndex((entry) => typeof entry === "string" && entry.trim() === params.clientKey);
  if (index < 0) {
    return { ok: true };
  }
  const res = await managementRequest(params, managementKey, { method: "DELETE", index });
  if (typeof res === "string") {
    return { ok: false, message: res };
  }
  if (!res.ok) {
    return { ok: false, message: refusal(res, "remove the client key") };
  }
  return { ok: true };
}

export type RouterClientKeyVerifyParams = {
  /** The router root (`normalizeRouterUpstreamRootUrl`). */
  routerRoot: string;
  /** The client key resolved by the turn path, sent as `Authorization: Bearer` to `GET <routerRoot>/v1/models`. */
  clientKey: string;
  fetchFn?: typeof fetch;
  /** Delays (ms) between retries after a non-200 or network error; defaults to 4 waits totalling 10 s. */
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Live check that `clientKey` is accepted by `GET <routerRoot>/v1/models` with HTTP 200. Retries a few times over
 * about 10 s so an async config reload on the router can settle; redirects fail immediately and are never followed.
 */
export async function verifyRouterClientKey(params: RouterClientKeyVerifyParams): Promise<RouterClientKeyResult> {
  const root = routerManagementWriteRoot(params.routerRoot);
  if (!root) {
    return { ok: false, message: ROOT_REFUSED };
  }
  const clientKey = params.clientKey.trim();
  if (!clientKey) {
    return { ok: false, message: "the resolved client key was empty" };
  }
  const url = new URL(root.href);
  url.pathname = `${root.pathname.replace(/\/+$/u, "")}${MODELS_PATH}`;
  if (url.origin !== root.origin) {
    return { ok: false, message: "the client-key check left the router's origin" };
  }
  const fetchFn = params.fetchFn ?? fetch;
  const delays = params.retryDelaysMs ?? CLIENT_KEY_VERIFY_RETRY_DELAYS_MS;
  const sleep = params.sleep ?? ((ms: number) => sleepWithAbort(ms));
  let lastFailure = "GET /v1/models did not return HTTP 200";
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    if (attempt > 0) {
      await sleep(delays[attempt - 1]);
    }
    try {
      const res = await fetchFn(url.href, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${clientKey}`,
          Accept: "application/json",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => {});
      if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
        return { ok: false, message: "the router answered GET /v1/models with a redirect" };
      }
      if (res.status === 200) {
        return { ok: true };
      }
      lastFailure =
        res.status === 401 || res.status === 403
          ? `the router refused the new client key on GET /v1/models (HTTP ${res.status})`
          : `GET /v1/models answered HTTP ${res.status} with the new client key`;
    } catch (error) {
      lastFailure = `GET /v1/models could not reach the router (${error instanceof Error ? error.name : "error"})`;
    }
  }
  return { ok: false, message: lastFailure };
}
