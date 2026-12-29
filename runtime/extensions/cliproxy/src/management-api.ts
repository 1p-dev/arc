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
 * - `POST /v8/management/requests/api-call {auth_index, method, url, header, data?}`: one account's usage read from
 *   the vendor's own quota/usage endpoint, with the router substituting `$TOKEN$`. Because `api-call` can forward the
 *   token to any URL, no caller passes a URL: only the fixed endpoints in `CLIPROXY_VENDOR_USAGE_TARGETS` (matching
 *   CLIProxyAPI v8.0.52's `#/quota` panel, excluding paid inference pings like `POST /v1/chat/completions`) are allowed.
 * - The same relay as `vendorLimitReset`: a request about limit resets that the account's own provider plugin declared
 *   (`ProviderLimitResetSupport`). No caller passes a body: it is made here from the declaration, and goes only to the
 *   vendor host this table already reads for that account type. One that uses a reset is sent only on the operator's yes.
 * - `GET /v0/management/debug`: read-only running-version probe (verified on CLIProxyAPI v8.0.52 and v8.1.14;
 *   returns `{"debug": bool}` in memory with zero disk/network side effects or secrets, while management middleware
 *   sets `X-CPA-VERSION`, `X-CPA-COMMIT`, and `X-CPA-BUILD-DATE` for Open Management version checks).
 * - `PATCH /v8/management/credentials/fields {name, prefix}`: the one write (A-1201-12). It gives one account the
 *   model prefix Arc names it by (`a1`), once, after the owner's confirm; `management-write.ts` sends only `name` and
 *   `prefix`, never another field (CLIProxyAPI v8.0.52, `auth_files_fields.go` PatchAuthFileFields).
 *
 * The key goes only to the router root core handed over (the row it was linked on), over https or to a loopback
 * address, and a redirect is an error, never followed.
 */

import { fillLimitResetCall, type ProviderLimitResetCall } from "player-one/plugin-sdk/provider-usage";

export const CLIPROXY_MANAGEMENT_ROUTES = Object.freeze({
  credentials: Object.freeze({ method: "GET", path: "/v8/management/credentials" }), // secret-scan-ok: a route name, not a credential
  credentialModels: Object.freeze({ method: "GET", path: "/v8/management/credentials/models" }),
  antigravityModelDefinitions: Object.freeze({
    method: "GET",
    path: "/v8/management/routing/model-definitions/antigravity",
  }),
  quotaFetch: Object.freeze({ method: "POST", path: "/v0/management/quota/fetch" }),
  vendorUsageApiCall: Object.freeze({ method: "POST", path: "/v8/management/requests/api-call" }),
  vendorLimitReset: Object.freeze({ method: "POST", path: "/v8/management/requests/api-call" }),
  serverVersion: Object.freeze({ method: "GET", path: "/v0/management/debug" }),
  credentialPrefix: Object.freeze({ method: "PATCH", path: "/v8/management/credentials/fields" }),
  authFiles: Object.freeze({ method: "GET", path: "/v0/management/auth-files" }),
  authFileStatus: Object.freeze({ method: "PATCH", path: "/v0/management/auth-files/status" }),
} as const);

export type CliProxyManagementRoute = keyof typeof CLIPROXY_MANAGEMENT_ROUTES;

export const ANTIGRAVITY_LOAD_CODE_ASSIST_BODY = '{"metadata":{"ideType":"ANTIGRAVITY"}}';

const ANTIGRAVITY_HEADERS = Object.freeze({
  Authorization: "Bearer $TOKEN$",
  "Content-Type": "application/json",
  "User-Agent": "antigravity/hub/2.23.0 darwin/arm64",
});

const KIMI_HEADERS = Object.freeze({
  Authorization: "Bearer $TOKEN$",
});

const KIMI_ME_HEADERS = Object.freeze({
  Authorization: "Bearer $TOKEN$",
  Accept: "application/json",
});

const XAI_GROK_HEADERS = Object.freeze({
  Authorization: "Bearer $TOKEN$",
  "x-xai-token-auth": "xai-grok-cli",
  "x-grok-client-version": "1.0.46",
  accept: "*/*",
  "user-agent": "grok-pager/1.0.46 grok-shell/1.0.46 (macos; aarch64)",
});

const XAI_API_HEADERS = Object.freeze({
  Authorization: "Bearer $TOKEN$",
  accept: "application/json",
});

/**
 * The ONLY vendor usage endpoints Arc ever asks CLIProxyAPI's `requests/api-call` to read.
 *
 * `requests/api-call` substitutes `$TOKEN$` with the account's real vendor token and sends it to whatever URL the
 * body names. No caller passes a URL: callers pick a target id from this frozen table (copied verbatim from
 * CLIProxyAPI v8.0.52 `/management.html`'s `#/quota` page, deliberately excluding `POST api.x.ai/v1/chat/completions`
 * so usage polling stays strictly read-only with zero inference spend), and `requestCliProxyManagement` refuses any
 * `vendorUsageApiCall` body whose URL, method, headers, or `data` fall outside this exact table.
 */
export const CLIPROXY_VENDOR_USAGE_TARGETS = Object.freeze({
  claude: Object.freeze({
    method: "GET",
    url: "https://api.anthropic.com/api/oauth/usage",
    bodyKind: "none",
    headers: Object.freeze({
      Authorization: "Bearer $TOKEN$",
      "User-Agent": "player-one",
      Accept: "application/json",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "oauth-2025-04-20",
    }),
  }),
  claudeProfile: Object.freeze({
    method: "GET",
    url: "https://api.anthropic.com/api/oauth/profile",
    bodyKind: "none",
    headers: Object.freeze({
      Authorization: "Bearer $TOKEN$",
      "User-Agent": "player-one",
      Accept: "application/json",
      "anthropic-version": "2023-06-01",
    }),
  }),
  codex: Object.freeze({
    method: "GET",
    url: "https://chatgpt.com/backend-api/wham/usage",
    bodyKind: "none",
    headers: Object.freeze({
      Authorization: "Bearer $TOKEN$",
      "User-Agent": "CodexBar",
      Accept: "application/json",
    }),
  }),
  codexResetCredits: Object.freeze({
    method: "GET",
    url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
    bodyKind: "none",
    headers: Object.freeze({
      Authorization: "Bearer $TOKEN$",
      "User-Agent": "CodexBar",
      Accept: "application/json",
    }),
  }),
  antigravityDaily: Object.freeze({
    method: "POST",
    url: "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
    bodyKind: "antigravity-project",
    headers: ANTIGRAVITY_HEADERS,
  }),
  antigravitySandbox: Object.freeze({
    method: "POST",
    url: "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary",
    bodyKind: "antigravity-project",
    headers: ANTIGRAVITY_HEADERS,
  }),
  antigravityProd: Object.freeze({
    method: "POST",
    url: "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
    bodyKind: "antigravity-project",
    headers: ANTIGRAVITY_HEADERS,
  }),
  antigravityLoadCodeAssist: Object.freeze({
    method: "POST",
    url: "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
    bodyKind: "antigravity-load-code-assist",
    headers: ANTIGRAVITY_HEADERS,
  }),
  kimiCom: Object.freeze({
    method: "GET",
    url: "https://api.kimi.com/coding/v1/usages",
    bodyKind: "none",
    headers: KIMI_HEADERS,
  }),
  kimiAi: Object.freeze({
    method: "GET",
    url: "https://api.kimi.ai/coding/v1/usages",
    bodyKind: "none",
    headers: KIMI_HEADERS,
  }),
  kimiComMe: Object.freeze({
    method: "GET",
    url: "https://api.kimi.com/coding/v1/me",
    bodyKind: "none",
    headers: KIMI_ME_HEADERS,
  }),
  kimiAiMe: Object.freeze({
    method: "GET",
    url: "https://api.kimi.ai/coding/v1/me",
    bodyKind: "none",
    headers: KIMI_ME_HEADERS,
  }),
  xaiBillingCredits: Object.freeze({
    method: "GET",
    url: "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
    bodyKind: "none",
    headers: XAI_GROK_HEADERS,
  }),
  xaiBilling: Object.freeze({
    method: "GET",
    url: "https://cli-chat-proxy.grok.com/v1/billing",
    bodyKind: "none",
    headers: XAI_GROK_HEADERS,
  }),
  xaiUser: Object.freeze({
    method: "GET",
    url: "https://cli-chat-proxy.grok.com/v1/user?include=subscription",
    bodyKind: "none",
    headers: XAI_GROK_HEADERS,
  }),
  xaiSettings: Object.freeze({
    method: "GET",
    url: "https://cli-chat-proxy.grok.com/v1/settings",
    bodyKind: "none",
    headers: XAI_GROK_HEADERS,
  }),
  xaiMe: Object.freeze({
    method: "GET",
    url: "https://api.x.ai/v1/me",
    bodyKind: "none",
    headers: XAI_API_HEADERS,
  }),
} as const);

export type CliProxyVendorUsageTarget = keyof typeof CLIPROXY_VENDOR_USAGE_TARGETS;

const CODEX_ACCOUNT_ID_HEADER = "ChatGPT-Account-Id";
/** The ChatGPT reads that may carry the account's workspace id. */
const CODEX_ACCOUNT_ID_TARGETS: ReadonlySet<CliProxyVendorUsageTarget> = new Set(["codex", "codexResetCredits"]);
const XAI_USER_ID_HEADER = "x-userid";
const MAX_TRANSIENT_HEADER_TOKEN_LENGTH = 256;
const ANTIGRAVITY_PROJECT_ID_RE = /^[A-Za-z0-9._:/-]{1,256}$/u;

function isValidHeaderToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_TRANSIENT_HEADER_TOKEN_LENGTH &&
    value.trim() === value &&
    !/[\r\n$]/u.test(value)
  );
}

export function isValidAntigravityProjectId(value: unknown): value is string {
  return typeof value === "string" && ANTIGRAVITY_PROJECT_ID_RE.test(value);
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

const ALLOWED_VENDOR_BODY_KEYS_NO_DATA = new Set(["auth_index", "method", "url", "header"]);
const ALLOWED_VENDOR_BODY_KEYS_WITH_DATA = new Set(["auth_index", "method", "url", "header", "data"]);

function assertAllowedVendorUsageData(
  bodyKind: (typeof CLIPROXY_VENDOR_USAGE_TARGETS)[CliProxyVendorUsageTarget]["bodyKind"],
  data: unknown,
): void {
  if (bodyKind === "none") {
    if (data !== undefined) {
      throw new CliProxyManagementError("Vendor usage GET request forbids data");
    }
    return;
  }
  if (typeof data !== "string") {
    throw new CliProxyManagementError("Vendor usage POST request requires string data");
  }
  if (bodyKind === "antigravity-load-code-assist") {
    if (data !== ANTIGRAVITY_LOAD_CODE_ASSIST_BODY) {
      throw new CliProxyManagementError("Vendor usage loadCodeAssist body mismatch");
    }
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new CliProxyManagementError("Vendor usage Antigravity body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliProxyManagementError("Vendor usage Antigravity body must be a JSON object");
  }
  const keys = Object.keys(parsed as Record<string, unknown>);
  if (keys.length !== 1 || keys[0] !== "project") {
    throw new CliProxyManagementError("Vendor usage Antigravity body may contain only project");
  }
  if (!isValidAntigravityProjectId((parsed as Record<string, unknown>).project)) {
    throw new CliProxyManagementError("Vendor usage Antigravity project id is invalid");
  }
}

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
  if (body.proxy_url !== undefined) {
    throw new CliProxyManagementError("Vendor usage request forbids proxy_url");
  }
  const allowedKeys =
    matched.target.bodyKind === "none" ? ALLOWED_VENDOR_BODY_KEYS_NO_DATA : ALLOWED_VENDOR_BODY_KEYS_WITH_DATA;
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) {
      throw new CliProxyManagementError(`Vendor usage request field not allowed: ${key}`);
    }
  }
  assertAllowedVendorUsageData(matched.target.bodyKind, body.data);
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
    if (CODEX_ACCOUNT_ID_TARGETS.has(matched.vendor) && key === CODEX_ACCOUNT_ID_HEADER) {
      if (!isValidHeaderToken(value)) {
        throw new CliProxyManagementError(`Vendor usage invalid ${CODEX_ACCOUNT_ID_HEADER} header`);
      }
      continue;
    }
    if ((matched.vendor === "xaiBillingCredits" || matched.vendor === "xaiBilling") && key === XAI_USER_ID_HEADER) {
      if (!isValidHeaderToken(value)) {
        throw new CliProxyManagementError(`Vendor usage invalid ${XAI_USER_ID_HEADER} header`);
      }
      continue;
    }
    throw new CliProxyManagementError(`Vendor usage header not allowed: ${key}`);
  }
}

export type CliProxyLimitResetVendor = "claude" | "codex";

/** The relay body for a declared request: only the router's own token marker and the account's handle are added. */
function limitResetRelayBody(
  params: NonNullable<Parameters<typeof requestCliProxyManagement>[0]["limitReset"]>,
): Record<string, unknown> {
  const authIndex = params.authIndex.trim();
  if (!authIndex) {
    throw new CliProxyManagementError("Limit reset request requires auth_index");
  }
  const usage = CLIPROXY_VENDOR_USAGE_TARGETS[params.vendor];
  const request = fillLimitResetCall(params.provider, params.call, {
    origin: new URL(usage.url).origin,
    ids: params.ids,
    ...(params.accountId ? { accountId: params.accountId } : {}),
  });
  return {
    auth_index: authIndex,
    method: request.method,
    url: request.url,
    header: { ...request.headers, Authorization: usage.headers.Authorization },
    ...(request.body ? { data: request.body } : {}),
  };
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Common unresolved placeholders that must never be sent as a Bearer management key. */
const PLACEHOLDER_MANAGEMENT_KEY_RE = /^(?:undefined|null|\$\{[^}]*\}|vault:.*)$/iu;

/** Plain http only to this computer (a CLIProxyAPI installed beside the gateway on 127.0.0.1:8317). */
function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(hostname);
}

/** True when the resolved CLIProxyAPI management root targets this computer (loopback). */
export function isLocalCliProxyRoot(root: URL): boolean {
  return isLoopbackHost(root.hostname);
}

function assertAllowedAuthFileStatusBody(body: Record<string, unknown> | undefined): void {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new CliProxyManagementError("Auth file status update requires a JSON body");
  }
  const keys = Object.keys(body);
  if (keys.length !== 2 || !Object.hasOwn(body, "name") || !Object.hasOwn(body, "disabled")) {
    throw new CliProxyManagementError("Auth file status update may contain only name and disabled");
  }
  if (typeof body.name !== "string" || !body.name.trim()) {
    throw new CliProxyManagementError("Auth file status update requires a non-empty name");
  }
  if (typeof body.disabled !== "boolean") {
    throw new CliProxyManagementError("Auth file status update requires a boolean disabled flag");
  }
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
  /** `vendorLimitReset` only, which takes no `body`: the declared request, filled and wrapped for the relay here. */
  limitReset?: {
    vendor: CliProxyLimitResetVendor;
    provider: string;
    authIndex: string;
    call: ProviderLimitResetCall;
    ids: Readonly<Record<string, string>>;
    accountId?: string;
  };
}): Promise<Response> {
  const route = Object.hasOwn(CLIPROXY_MANAGEMENT_ROUTES, params.route)
    ? CLIPROXY_MANAGEMENT_ROUTES[params.route]
    : undefined;
  if (!route) {
    throw new CliProxyManagementError(`Route not allowed: ${String(params.route)}`);
  }
  if (
    (params.route === "vendorLimitReset") !== (params.limitReset !== undefined) ||
    (params.limitReset && params.body)
  ) {
    throw new CliProxyManagementError("A limit reset request goes on its own route, as its provider declared it");
  }
  const body = params.limitReset ? limitResetRelayBody(params.limitReset) : params.body;
  if (params.route === "vendorUsageApiCall") {
    assertAllowedVendorUsageApiCallBody(params.body);
  } else if (params.route === "authFileStatus") {
    assertAllowedAuthFileStatusBody(params.body);
  }
  const managementKey = typeof params.managementKey === "string" ? params.managementKey.trim() : "";
  if (!managementKey) {
    throw new CliProxyManagementError("Router management key is empty: relink it on Accounts & Pools");
  }
  if (PLACEHOLDER_MANAGEMENT_KEY_RE.test(managementKey)) {
    throw new CliProxyManagementError(
      "Router management key looks like an unresolved placeholder: relink it on Accounts & Pools",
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
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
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
 * fixed endpoints in `CLIPROXY_VENDOR_USAGE_TARGETS`. Callers pass a target id from that table, never a URL.
 */
export async function requestCliProxyVendorUsage(params: {
  root: URL;
  vendor: CliProxyVendorUsageTarget;
  authIndex: string;
  managementKey: string;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  /** Optional transient Codex workspace id (`ChatGPT-Account-Id`), forwarded only on `codex*` reads. */
  accountId?: string;
  /** Optional transient Antigravity GCP project id, forwarded only on Antigravity quota summary POSTs. */
  projectId?: string;
  /** Optional transient Grok/xAI user id (`x-userid`), forwarded only on `xaiBilling*` reads. */
  userId?: string;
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
    CODEX_ACCOUNT_ID_TARGETS.has(params.vendor) && isValidHeaderToken(trimmedAccountId) ? trimmedAccountId : undefined;
  const trimmedUserId = typeof params.userId === "string" ? params.userId.trim() : "";
  const xaiUserId =
    (params.vendor === "xaiBillingCredits" || params.vendor === "xaiBilling") && isValidHeaderToken(trimmedUserId)
      ? trimmedUserId
      : undefined;
  let data: string | undefined;
  if (target.bodyKind === "antigravity-load-code-assist") {
    data = ANTIGRAVITY_LOAD_CODE_ASSIST_BODY;
  } else if (target.bodyKind === "antigravity-project") {
    const trimmedProjectId = typeof params.projectId === "string" ? params.projectId.trim() : "";
    if (!isValidAntigravityProjectId(trimmedProjectId)) {
      throw new CliProxyManagementError("Vendor usage Antigravity request requires a valid project id");
    }
    data = JSON.stringify({ project: trimmedProjectId });
  }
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
        ...(xaiUserId ? { [XAI_USER_ID_HEADER]: xaiUserId } : {}),
      },
      ...(data !== undefined ? { data } : {}),
    },
  });
}
