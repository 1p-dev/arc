/**
 * The only CLIProxyAPI management routes Arc calls, and the one function that calls them (router plan v2, B-5a).
 *
 * The management key can reset quotas, cooldowns and usage counts (`POST /v0/management/quota/reset`, `DELETE` and
 * `POST .../plugins/:id/quota/reset`, `POST /v8/management/routing/cooldown/reset`; cpa-key-billing declares
 * `supports_reset`), and `GET .../observability/usage/queue` pops and destroys the usage queue. So a request names a
 * route from this table, never a path, and the table holds four reads and one write:
 * - `GET /v8/management/credentials`: every account behind the router, its health, cooldowns, request counts and the
 *   vendor's own rate-limit headers from its last answer (`quota.signals`).
 * - `GET /v8/management/credentials/models?name=`: the models one account serves (B-2 reads it).
 * - `GET /v8/management/routing/model-definitions/antigravity`: the effort levels Antigravity's own ids take, and
 *   whether each can switch thinking off (B-4). The channel is fixed in the path: no caller names one. A static
 *   registry read (`model_definitions.go` GetStaticModelDefinitions); its sibling `POST .../model-definitions/refresh`
 *   refetches the catalogue and is never called.
 * - `POST /v0/management/quota/fetch {auth_index}`: one account's windows from the router's quota plugin. A POST only
 *   because the route takes a body; it changes nothing (CLIProxyAPI v8.0.52, `plugin_quota.go` FetchCredentialQuota).
 * - `POST /v8/management/requests/api-call {auth_index, method: "GET", url, header}`: one account's usage read from
 *   the vendor's own OAuth usage endpoint, with the router substituting `$TOKEN$`. Because `api-call` can forward the
 *   token to any URL, no caller passes a URL: only the two fixed URLs in `CLIPROXY_VENDOR_USAGE_TARGETS` are allowed.
 * - `PATCH /v8/management/credentials/fields {name, prefix}`: the one write (A-1201-12). It gives one account the
 *   model prefix Arc names it by (`a1`), once, after the owner's confirm; `management-write.ts` sends only `name` and
 *   `prefix`, never another field (CLIProxyAPI v8.0.52, `auth_files_fields.go` PatchAuthFileFields).
 *
 * The key goes only to the router root core handed over (the row it was linked on), over https or to a loopback
 * address, and a redirect is an error, never followed.
 */

export const CLIPROXY_MANAGEMENT_ROUTES = Object.freeze({
  credentials: Object.freeze({ method: "GET", path: "/v8/management/credentials" }), // secret-scan-ok: a route name, not a credential
  credentialModels: Object.freeze({ method: "GET", path: "/v8/management/credentials/models" }),
  antigravityModelDefinitions: Object.freeze({
    method: "GET",
    path: "/v8/management/routing/model-definitions/antigravity",
  }),
  quotaFetch: Object.freeze({ method: "POST", path: "/v0/management/quota/fetch" }),
  vendorUsageApiCall: Object.freeze({ method: "POST", path: "/v8/management/requests/api-call" }),
  credentialPrefix: Object.freeze({ method: "PATCH", path: "/v8/management/credentials/fields" }),
} as const);

export type CliProxyManagementRoute = keyof typeof CLIPROXY_MANAGEMENT_ROUTES;

/**
 * The ONLY vendor usage endpoints Arc ever asks CLIProxyAPI's `requests/api-call` to read.
 *
 * `requests/api-call` substitutes `$TOKEN$` with the account's real vendor OAuth token and sends it to whatever URL
 * the body names. No caller passes a URL: callers pick `"claude"` or `"codex"` from this frozen table, and
 * `requestCliProxyManagement` also refuses any `vendorUsageApiCall` body whose URL is outside this exact set.
 */
export const CLIPROXY_VENDOR_USAGE_TARGETS = Object.freeze({
  claude: Object.freeze({
    method: "GET",
    url: "https://api.anthropic.com/api/oauth/usage",
    headers: Object.freeze({
      Authorization: "Bearer $TOKEN$",
      "User-Agent": "player-one",
      Accept: "application/json",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "oauth-2025-04-20",
    }),
  }),
  codex: Object.freeze({
    method: "GET",
    url: "https://chatgpt.com/backend-api/wham/usage",
    headers: Object.freeze({
      Authorization: "Bearer $TOKEN$",
      "User-Agent": "CodexBar",
      Accept: "application/json",
    }),
  }),
} as const);

export type CliProxyVendorUsageTarget = keyof typeof CLIPROXY_VENDOR_USAGE_TARGETS;

const CODEX_ACCOUNT_ID_HEADER = "ChatGPT-Account-Id";
const MAX_CODEX_ACCOUNT_ID_LENGTH = 256;

function isValidCodexAccountId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_CODEX_ACCOUNT_ID_LENGTH &&
    value.trim() === value &&
    !/[\r\n]/u.test(value)
  );
}

const VENDOR_USAGE_TARGET_BY_URL: ReadonlyMap<
  string,
  {
    vendor: CliProxyVendorUsageTarget;
    target: (typeof CLIPROXY_VENDOR_USAGE_TARGETS)[CliProxyVendorUsageTarget];
  }
> = new Map(
  (
    Object.entries(CLIPROXY_VENDOR_USAGE_TARGETS) as Array<
      [CliProxyVendorUsageTarget, (typeof CLIPROXY_VENDOR_USAGE_TARGETS)[CliProxyVendorUsageTarget]]
    >
  ).map(([vendor, target]) => [target.url, { vendor, target }]),
);

function assertAllowedVendorUsageApiCallBody(body: Record<string, unknown> | undefined): void {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new CliProxyManagementError("Vendor usage request body is required");
  }
  if (typeof body.auth_index !== "string" || !body.auth_index.trim()) {
    throw new CliProxyManagementError("Vendor usage request requires auth_index");
  }
  const matched = typeof body.url === "string" ? VENDOR_USAGE_TARGET_BY_URL.get(body.url) : undefined;
  if (!matched) {
    throw new CliProxyManagementError(`Vendor usage URL not allowed: ${String(body.url)}`);
  }
  if (body.method !== matched.target.method) {
    throw new CliProxyManagementError(`Vendor usage method not allowed: ${String(body.method)}`);
  }
  if (body.proxy_url !== undefined || body.data !== undefined) {
    throw new CliProxyManagementError("Vendor usage request forbids proxy_url and data");
  }
  if (typeof body.header !== "object" || body.header === null || Array.isArray(body.header)) {
    throw new CliProxyManagementError("Vendor usage request header must be an object");
  }
  const header = body.header as Record<string, unknown>;
  const expectedHeaders = matched.target.headers as Record<string, string>;
  for (const [reqKey, reqVal] of Object.entries(expectedHeaders)) {
    if (!Object.hasOwn(header, reqKey) || header[reqKey] !== reqVal) {
      throw new CliProxyManagementError(`Vendor usage header mismatch: ${reqKey}`);
    }
  }
  const seenLower = new Set<string>();
  for (const [key, value] of Object.entries(header)) {
    const lower = key.trim().toLowerCase();
    if (seenLower.has(lower)) {
      throw new CliProxyManagementError(`Vendor usage duplicate header: ${key}`);
    }
    seenLower.add(lower);
    if (Object.hasOwn(expectedHeaders, key)) {
      if (value !== expectedHeaders[key]) {
        throw new CliProxyManagementError(`Vendor usage header mismatch: ${key}`);
      }
      continue;
    }
    if (matched.vendor === "codex" && key === CODEX_ACCOUNT_ID_HEADER) {
      if (!isValidCodexAccountId(value)) {
        throw new CliProxyManagementError(`Vendor usage invalid ${CODEX_ACCOUNT_ID_HEADER} header`);
      }
      continue;
    }
    throw new CliProxyManagementError(`Vendor usage header not allowed: ${key}`);
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Common unresolved placeholders that must never be sent as a Bearer management key. */
const PLACEHOLDER_MANAGEMENT_KEY_RE = /^(?:undefined|null|\$\{[^}]*\}|vault:.*)$/iu;

/** Plain http only to this computer (a CLIProxyAPI installed beside the gateway on 127.0.0.1:8317). */
function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(hostname);
}

/**
 * The root a management request may go to, from the router root core handed over: https, or http to a loopback
 * address; no credentials, query or fragment in it. Undefined refuses the read.
 */
export function resolveCliProxyManagementRoot(routerRoot: string | undefined): URL | undefined {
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

export class CliProxyManagementError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly response?: Response,
  ) {
    super(message);
    this.name = "CliProxyManagementError";
  }
}

/**
 * One request to an allow-listed management route on `root`, with the management key, never following a redirect.
 * Returns the response for any status (the caller decides what 501 or 404 mean); throws before any network call on a
 * disallowed route, an empty or whitespace-only management key, or a URL that left the root's origin, and throws on a
 * redirect answer.
 */
export async function requestCliProxyManagement(params: {
  root: URL;
  route: CliProxyManagementRoute;
  managementKey: string;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
}): Promise<Response> {
  const route = Object.hasOwn(CLIPROXY_MANAGEMENT_ROUTES, params.route)
    ? CLIPROXY_MANAGEMENT_ROUTES[params.route]
    : undefined;
  if (!route) {
    throw new CliProxyManagementError(`Route not allowed: ${String(params.route)}`);
  }
  if (params.route === "vendorUsageApiCall") {
    assertAllowedVendorUsageApiCallBody(params.body);
  }
  const managementKey = typeof params.managementKey === "string" ? params.managementKey.trim() : "";
  if (!managementKey) {
    throw new CliProxyManagementError("Router management key is empty: relink it on Accounts");
  }
  if (PLACEHOLDER_MANAGEMENT_KEY_RE.test(managementKey)) {
    throw new CliProxyManagementError(
      "Router management key looks like an unresolved placeholder: relink it on Accounts",
    );
  }
  const url = new URL(params.root.href);
  // A root without a path reads back as "/", so drop the trailing slash before joining.
  url.pathname = `${params.root.pathname.replace(/\/+$/u, "")}${route.path}`;
  for (const [name, value] of Object.entries(params.query ?? {})) {
    url.searchParams.set(name, value);
  }
  if (url.origin !== params.root.origin) {
    throw new CliProxyManagementError("Management request left the router's origin");
  }
  const res = await params.fetchFn(url.href, {
    method: route.method,
    headers: {
      Authorization: `Bearer ${managementKey}`,
      Accept: "application/json",
      ...(params.body ? { "Content-Type": "application/json" } : {}),
    },
    ...(params.body ? { body: JSON.stringify(params.body) } : {}),
    redirect: "error",
    signal: params.signal,
  });
  if (res.redirected || (res.status >= 300 && res.status < 400)) {
    throw new CliProxyManagementError("The router answered with a redirect", res.status);
  }
  return res;
}

/**
 * One vendor usage read through CLIProxyAPI's `POST /v8/management/requests/api-call`, strictly restricted to the
 * two fixed endpoints in `CLIPROXY_VENDOR_USAGE_TARGETS`. Callers pass `"claude"` or `"codex"`, never a URL.
 */
export async function requestCliProxyVendorUsage(params: {
  root: URL;
  vendor: CliProxyVendorUsageTarget;
  authIndex: string;
  managementKey: string;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  /** Optional transient Codex workspace id (`ChatGPT-Account-Id`), forwarded only on `codex` reads. */
  accountId?: string;
}): Promise<Response> {
  const target = Object.hasOwn(CLIPROXY_VENDOR_USAGE_TARGETS, params.vendor)
    ? CLIPROXY_VENDOR_USAGE_TARGETS[params.vendor]
    : undefined;
  if (!target) {
    throw new CliProxyManagementError(`Vendor usage target not allowed: ${String(params.vendor)}`);
  }
  const authIndex = typeof params.authIndex === "string" ? params.authIndex.trim() : "";
  if (!authIndex) {
    throw new CliProxyManagementError("Vendor usage request requires auth_index");
  }
  const trimmedAccountId = typeof params.accountId === "string" ? params.accountId.trim() : "";
  const codexAccountId =
    params.vendor === "codex" && isValidCodexAccountId(trimmedAccountId) ? trimmedAccountId : undefined;
  return await requestCliProxyManagement({
    root: params.root,
    route: "vendorUsageApiCall",
    managementKey: params.managementKey,
    fetchFn: params.fetchFn,
    signal: params.signal,
    body: {
      auth_index: authIndex,
      method: target.method,
      url: target.url,
      header: {
        ...target.headers,
        ...(codexAccountId ? { [CODEX_ACCOUNT_ID_HEADER]: codexAccountId } : {}),
      },
    },
  });
}
