/**
 * Adding and removing a client key on a CLIProxyAPI router with its management key (`providers` action=connect_router,
 * T-ed83194ae649): the one write Arc makes to a router's config. Arc makes the client key itself, so nobody types it.
 *
 * - The key goes to the router root alone: https, or http to a loopback address; no credentials, query or fragment.
 *   A redirect is an error, never followed. This is the rule the cliproxy plugin's reads keep
 *   (`extensions/cliproxy/src/management-api.ts`).
 * - Every request goes through `guardRouterManagementFetch`, so a management key the router refused recently sends
 *   nothing.
 * - The client key travels in a request body only, never in a URL: CLIProxyAPI's `DELETE ?value=` would put it there,
 *   so a removal finds the entry's index server-side and deletes by index. The list the router answers with holds
 *   every client key; it is read here and never returned.
 * - Routes (CLIProxyAPI v8.0.52, `config_lists.go`): `PATCH /v0/management/api-keys {"old": V, "new": V}` replaces a
 *   matching entry or appends one, so adding is idempotent; `GET` lists them; `DELETE ?index=N` removes one.
 */

import { isLoopbackHost } from "../net.js";
import { guardRouterManagementFetch } from "./management-hold.js";

const API_KEYS_PATH = "/v0/management/api-keys";
const REQUEST_TIMEOUT_MS = 15_000;

export type RouterClientKeyResult = { ok: true } | { ok: false; message: string };

export type RouterClientKeyParams = {
  /** The provider row id, for the management-key hold. */
  provider: string;
  /** The router root (`normalizeRouterUpstreamRootUrl`). */
  routerRoot: string;
  managementKey: string;
  clientKey: string;
  fetchFn?: typeof fetch;
};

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
  params: RouterClientKeyParams,
  request: { method: "GET" | "PATCH" | "DELETE"; index?: number; body?: Record<string, string> },
): Promise<Response | string> {
  const root = routerManagementWriteRoot(params.routerRoot);
  if (!root) {
    return "the router address must be https, or http to this computer, with nothing but a path in it";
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
    managementKey: params.managementKey,
    fetchFn: params.fetchFn ?? fetch,
  });
  try {
    const res = await fetchFn(url.href, {
      method: request.method,
      headers: {
        Authorization: `Bearer ${params.managementKey}`,
        Accept: "application/json",
        ...(request.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(request.body ? { body: JSON.stringify(request.body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.redirected || (res.status >= 300 && res.status < 400)) {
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
  const res = await managementRequest(params, {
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

/** Remove `clientKey` from the router's client keys, by its index; a key that is not there is already removed. */
export async function removeRouterClientKey(params: RouterClientKeyParams): Promise<RouterClientKeyResult> {
  const listed = await managementRequest(params, { method: "GET" });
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
  const res = await managementRequest(params, { method: "DELETE", index });
  if (typeof res === "string") {
    return { ok: false, message: res };
  }
  if (!res.ok) {
    return { ok: false, message: refusal(res, "remove the client key") };
  }
  return { ok: true };
}
