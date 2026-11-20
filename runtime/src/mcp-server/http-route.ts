import type { IncomingMessage, ServerResponse } from "node:http";
import { type ApiKeyScope, isMcpScope, MCP_SCOPES } from "../canon/api-key-scopes.js";
import { loadConfig } from "../config/config.js";
import type { ApiKeyRecord } from "../gateway/api-keys-store.js";
import { type AuthRateLimiter, createAuthRateLimiter, type RateLimitCheckResult } from "../gateway/auth-rate-limit.js";
import { authorizeHttpGatewayConnect } from "../gateway/auth.js";
import { sendGatewayAuthFailure, sendJson, sendMethodNotAllowed, sendUnauthorized } from "../gateway/http-common.js";
import { getBearerToken } from "../gateway/http-utils.js";
import {
  isLoopbackAddress,
  isLoopbackHost,
  isPrivateOrLoopbackHost,
  isTrustedProxyAddress,
  resolveHostName,
} from "../gateway/net.js";
import { readJsonBodyWithLimit } from "../infra/http-body.js";
import { reconstructForwardedRequestUrl } from "../infra/net/forwarded-request-url.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { readSeatKeyRow } from "../seat-keys/store.js";
import type { SeatKeyRow } from "../seat-keys/types.js";
import { MCP_BUDGET } from "./budget.js";
import { isHarnessKey, type McpPrincipal } from "./caller.js";
import { HARNESS_SESSION_TOKEN_PREFIX, resolveHarnessSessionToken } from "./harness-session/credential.js";
import { type McpSeatPrincipal, seatPrincipalOf } from "./seat-principal.js";

const log = createSubsystemLogger("mcp");

/**
 * Limiter scopes, named here so no caller invents one by typo. Failed
 * authentications are counted by the key check itself, on its own limiter.
 */
const REQUEST_SCOPE = "mcp-request";
const toolScope = (tool: string) => `mcp-tool:${tool}`;
/** Failed harness session credentials, counted apart from failed keys so the two never lock each other out. */
const HARNESS_SESSION_AUTH_SCOPE = "mcp-harness-session";
/** `manager_respond` calls counted by the starter they reach, across every harness session it started. */
const STARTER_SCOPE = "mcp-starter:manager_respond";

// Built on first use, never at module scope: a limiter starts an interval.
type Limiters = { failedAuth: AuthRateLimiter; requests: AuthRateLimiter; tools: Map<string, AuthRateLimiter> };
let limiters: Limiters | null = null;

function mcpLimiters(): Limiters {
  limiters ??= {
    failedAuth: createAuthRateLimiter({
      maxAttempts: MCP_BUDGET.failedAuthPerAddress,
      windowMs: MCP_BUDGET.failedAuthWindowMs,
      lockoutMs: MCP_BUDGET.failedAuthLockoutMs,
      exemptLoopback: false,
    }),
    requests: createAuthRateLimiter({
      maxAttempts: MCP_BUDGET.requestsPerKey,
      windowMs: MCP_BUDGET.requestWindowMs,
      lockoutMs: MCP_BUDGET.requestWindowMs,
      exemptLoopback: false,
    }),
    tools: new Map(),
  };
  return limiters;
}

function toolLimiter(tool: string, cap: number): AuthRateLimiter {
  const { tools } = mcpLimiters();
  let limiter = tools.get(tool);
  if (!limiter) {
    limiter = createAuthRateLimiter({
      maxAttempts: cap,
      windowMs: MCP_BUDGET.requestWindowMs,
      lockoutMs: MCP_BUDGET.requestWindowMs,
      exemptLoopback: false,
    });
    tools.set(tool, limiter);
  }
  return limiter;
}

/** For a test that wants the next case to start from empty counters. */
export function resetMcpRateLimitsForTests(): void {
  if (limiters) {
    limiters.failedAuth.dispose();
    limiters.requests.dispose();
    for (const limiter of limiters.tools.values()) {
      limiter.dispose();
    }
  }
  limiters = null;
}

/**
 * Spends one unit of a key's budget, or says how long to wait. These limiters
 * count failures by design; here every request is one, so the budget is the
 * limiter's attempt count and its lockout is the wait.
 */
function spend(limiter: AuthRateLimiter, keyId: string, scope: string): RateLimitCheckResult {
  const verdict = limiter.check({ identity: keyId }, scope);
  if (verdict.allowed) {
    limiter.recordFailure({ identity: keyId }, scope);
  }
  return verdict;
}

function sendOverBudget(res: ServerResponse, retryAfterMs: number, message: string): void {
  res.setHeader("Retry-After", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
  sendJson(res, 429, { error: { message, type: "rate_limited" } });
}

/** The tools a JSON-RPC body calls: one message, or each message of a batch. */
function calledToolNames(body: unknown): string[] {
  const messages = Array.isArray(body) ? body : [body];
  return messages.flatMap((message) => {
    const record = message && typeof message === "object" ? (message as Record<string, unknown>) : undefined;
    const params =
      record?.params && typeof record.params === "object" ? (record.params as Record<string, unknown>) : undefined;
    return record?.method === "tools/call" && typeof params?.name === "string" ? [params.name] : [];
  });
}

function gatewayNetworkConfig(): { trustedProxies: string[]; allowRealIpFallback: boolean } {
  try {
    const gateway = loadConfig().gateway;
    return {
      trustedProxies: Array.isArray(gateway?.trustedProxies) ? gateway.trustedProxies : [],
      allowRealIpFallback: gateway?.allowRealIpFallback === true,
    };
  } catch {
    // The socket peer is the only fact left; refusing still works.
    return { trustedProxies: [], allowRealIpFallback: false };
  }
}

/**
 * The origin the harness reached this instance at, which `setup` reports back
 * so the harness can name the instance it saved the skill for.
 *
 * The reconstruction is the shared one the A2A routes and the telephony
 * webhooks use. Forwarded headers count only when the request came from one of
 * the gateway's configured trusted proxies (`gateway.trustedProxies`, matched
 * as the gateway matches them); otherwise the `Host` header decides. Without a
 * vouched-for scheme, a private or loopback host is taken as plain HTTP and
 * any other name as HTTPS, which is how an instance on a real hostname is
 * reached. The answer goes back only to the key that asked, so a harness that
 * sends a wrong `Host` misleads nobody but itself.
 */
export function mcpRequestOrigin(req: IncomingMessage, trustedProxies: readonly string[]): string | null {
  const remoteAddress = req.socket?.remoteAddress;
  const viaTrustedProxy = isTrustedProxyAddress(remoteAddress, [...trustedProxies]);
  const host = resolveHostName(typeof req.headers.host === "string" ? req.headers.host : undefined);
  const encrypted = (req.socket as { encrypted?: boolean } | undefined)?.encrypted === true;
  const url = reconstructForwardedRequestUrl(
    { headers: req.headers, url: req.url ?? "/", ...(remoteAddress ? { remoteAddress } : {}) },
    {
      trustForwardingHeaders: viaTrustedProxy,
      trustForwardedProto: viaTrustedProxy,
      preservePort: true,
      defaultScheme: encrypted || !host || !isPrivateOrLoopbackHost(host) ? "https" : "http",
    },
  );
  // `<scheme>://<authority><path>`; an empty authority means no header named a host.
  const authority = /^https?:\/\/([^/]+)/.exec(url);
  if (!authority) {
    return null;
  }
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * What the budgets count a principal by, and how the logs name it (an id,
 * never a secret). `starterSessionKey` is the chat its `manager_respond`
 * reaches, for the per-starter cap: a harness session's starter, or a seat's
 * holder, so every harness one session started, here or on a machine, shares it.
 */
function callerOf(principal: McpPrincipal): { budgetId: string; who: string; starterSessionKey?: string } {
  switch (principal.kind) {
    case "key":
      return { budgetId: principal.key.id, who: `key=${principal.key.id}` };
    case "harness-session":
      return {
        budgetId: principal.session.sessionKey,
        who: `credential=${principal.session.credentialId}`,
        starterSessionKey: principal.session.starterSessionKey,
      };
    case "seat":
      return {
        budgetId: principal.seat.keyId,
        who: `seat=${principal.seat.keyId}`,
        starterSessionKey: principal.seat.holderSessionKey,
      };
  }
}

function declaredBodyBytes(req: IncomingMessage): number | null {
  const raw = req.headers["content-length"];
  const parsed = typeof raw === "string" ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * `/mcp`: one endpoint and one key for a coding harness (private-repo/1p/plans/easy-mcp/PLAN.md,
 * "Endpoint"). A core route with `auth: "plugin"`, so this handler does its
 * own refusals, as the A2A and webhook routes do.
 *
 * In order, and each before anything costs more: POST only (405); an `ek_`
 * key with an MCP scope and a contact, a live machine seat's `ek_` key from
 * any host (`authenticateKey`), or the `eh_` credential of a harness session
 * Player One started from this machine (`harness-session/`), or one identical 401
 * whatever was wrong with it, failures counted per address; the caller's
 * request budget (429); the body cap (413); the per-tool caps (429). Only
 * then is the MCP half loaded (`server.runtime.ts`), on the first request
 * rather than at boot.
 */
export async function handleMcpHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: { maxBodyBytes?: number } = {},
): Promise<boolean> {
  if (req.method !== "POST") {
    // Stateless: there is no stream to open (GET) and no session to end (DELETE).
    sendMethodNotAllowed(res, "POST");
    return true;
  }

  const token = getBearerToken(req); // secret-scan-ok: request reference only
  const network = gatewayNetworkConfig();
  const principal = token?.startsWith(HARNESS_SESSION_TOKEN_PREFIX)
    ? authenticateHarnessSession(req, res, token)
    : await authenticateKey(req, res, token, network);
  if (!principal) {
    return true;
  }
  // The budgets are the caller's: a key's id (a seat key's too), or the
  // harness session's key, which outlives each credential minted for it.
  const { budgetId, who, starterSessionKey } = callerOf(principal);

  const requestBudget = spend(mcpLimiters().requests, budgetId, REQUEST_SCOPE);
  if (!requestBudget.allowed) {
    log.info(`evt=mcp_request_budget_spent ${who} retryAfterMs=${requestBudget.retryAfterMs}`);
    sendOverBudget(
      res,
      requestBudget.retryAfterMs,
      `This key made more than ${MCP_BUDGET.requestsPerKey} requests in a minute. Wait before trying again.`,
    );
    return true;
  }

  const maxBytes = options.maxBodyBytes ?? MCP_BUDGET.maxBodyBytes;
  const declared = declaredBodyBytes(req);
  if (declared !== null && declared > maxBytes) {
    // Answered before reading a byte; the connection closes after it.
    res.setHeader("Connection", "close");
    sendJson(res, 413, { error: { message: `Request body over ${maxBytes} bytes.`, type: "payload_too_large" } });
    return true;
  }
  const body = await readJsonBodyWithLimit(req, { maxBytes, emptyObjectOnEmpty: false });
  if (!body.ok) {
    if (res.headersSent || res.writableEnded || res.destroyed) {
      return true;
    }
    if (body.code === "PAYLOAD_TOO_LARGE") {
      sendJson(res, 413, { error: { message: `Request body over ${maxBytes} bytes.`, type: "payload_too_large" } });
    } else if (body.code === "REQUEST_BODY_TIMEOUT") {
      sendJson(res, 408, { error: { message: "Request body timed out.", type: "request_timeout" } });
    } else {
      sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    return true;
  }

  for (const tool of calledToolNames(body.value)) {
    const cap = MCP_BUDGET.toolCallsPerKey[tool];
    if (cap === undefined) {
      continue;
    }
    const toolBudget = spend(toolLimiter(tool, cap), budgetId, toolScope(tool));
    if (!toolBudget.allowed) {
      log.info(`evt=mcp_tool_budget_spent ${who} tool=${tool} retryAfterMs=${toolBudget.retryAfterMs}`);
      sendOverBudget(
        res,
        toolBudget.retryAfterMs,
        `This key called ${tool} more than ${cap} times in a minute. Wait before calling it again.`,
      );
      return true;
    }
    // Each report starts a turn in the starter's chat, so every harness
    // session one starter runs shares a budget too.
    if (starterSessionKey !== undefined && tool === "manager_respond") {
      const starterCap = MCP_BUDGET.managerRespondPerStarter;
      const starterBudget = spend(toolLimiter(STARTER_SCOPE, starterCap), starterSessionKey, STARTER_SCOPE);
      if (!starterBudget.allowed) {
        log.info(
          `evt=mcp_tool_budget_spent ${who} tool=${tool} per=starter retryAfterMs=${starterBudget.retryAfterMs}`,
        );
        sendOverBudget(
          res,
          starterBudget.retryAfterMs,
          `The sessions this session's starter runs called ${tool} more than ${starterCap} times in a minute. Wait before calling it again.`,
        );
        return true;
      }
    }
  }

  const { serveMcpRequest } = await import("./server.runtime.js");
  await serveMcpRequest({
    req,
    res,
    body: body.value,
    principal,
    origin: mcpRequestOrigin(req, network.trustedProxies),
  });
  return true;
}

type GatewayNetwork = ReturnType<typeof gatewayNetworkConfig>;

/**
 * The scopes an `ek_` key on `/mcp` may hold: any MCP scope, or `completions`,
 * which is a seat key's one scope. Which keys of them are served is
 * `mcpKeyKind`'s, so a `completions` key that is not a machine seat's is
 * refused, and counted, exactly as before.
 */
const MCP_ROUTE_SCOPES: readonly ApiKeyScope[] = [...MCP_SCOPES, "completions"];

/**
 * What a resolved key is to `/mcp`, from its own rows and nothing in the
 * request: a machine seat's key (its `seat_keys` row, read once here), an MCP
 * key (not a seat key, holding an MCP scope), or neither. A gateway-made
 * `harness:` seat's key is neither: its session has the `eh_` credential. A
 * storage fault refuses.
 *
 * A seat key reaches here only once the seat-key gate let it authenticate
 * (`resolveApiKeyByToken` asks `seat-keys/gate.ts` for every seat key), so an
 * ended seat's key never does: it is refused by the store, and its 401 is not
 * counted as a guess (`isKnownSeatKeyToken`, `authorizeHttpGatewayConnect`).
 */
function mcpKeyKind(
  keyId: string,
  record: ApiKeyRecord,
): { kind: "seat"; seat: McpSeatPrincipal } | { kind: "key" } | { kind: "refused" } {
  let row: SeatKeyRow | undefined;
  try {
    row = readSeatKeyRow(keyId);
  } catch {
    return { kind: "refused" };
  }
  if (row) {
    const seat = seatPrincipalOf(row);
    return seat ? { kind: "seat", seat } : { kind: "refused" };
  }
  return record.scopes.some(isMcpScope) ? { kind: "key" } : { kind: "refused" };
}

/**
 * A harness key or a machine seat's key, or null once the refusal has been
 * answered.
 *
 * A SEAT KEY IS TAKEN FROM ANY HOST. It is a bearer `ek_` key made for a
 * harness on another machine, a paired computer or a server, and it travels
 * over TLS like every `ek_` key; unlike the `eh_` credential it was never
 * meant to stay on this machine. What it opens is the session tools and
 * nothing else (`server.runtime.ts`), for its holder, while its seat stands.
 */
async function authenticateKey(
  req: IncomingMessage,
  res: ServerResponse,
  token: string | undefined,
  network: GatewayNetwork,
): Promise<McpPrincipal | null> {
  // Written by the key check's callback below, for the key it accepted.
  const accepted: { seat?: McpSeatPrincipal } = {};
  const auth = await authorizeHttpGatewayConnect({
    connectAuth: token ? { token, password: token } : null,
    req,
    ...network,
    rateLimiter: mcpLimiters().failedAuth,
    requiredApiKeyScope: MCP_ROUTE_SCOPES,
    // Refused here, before the limiter's reset, so a key that is neither counts as a failed guess, as it always did.
    acceptApiKey: (keyId, record) => {
      const verdict = mcpKeyKind(keyId, record);
      accepted.seat = verdict.kind === "seat" ? verdict.seat : undefined;
      return verdict.kind !== "refused";
    },
    allowGatewayAuth: false,
  });
  const seat = accepted.seat;
  if (auth.ok && auth.apiKey && seat && seat.keyId === auth.apiKey.id) {
    return { kind: "seat", seat };
  }
  // A seat principal for any other key than the one accepted is never an MCP key: refused.
  if (!auth.ok || !auth.apiKey || seat || !isHarnessKey(auth.apiKey)) {
    // One answer for a missing, unknown, revoked, expired or non-MCP key, so
    // the response says nothing about which it was.
    if (auth.rateLimited) {
      sendGatewayAuthFailure(res, auth);
    } else {
      sendUnauthorized(res);
    }
    return null;
  }
  return { kind: "key", key: auth.apiKey };
}

/**
 * A harness session's credential, or null once the refusal has been answered,
 * with the same 401 a key gets.
 *
 * ONLY FROM THIS MACHINE, DIRECTLY. A session's harness runs here and reaches
 * the gateway on 127.0.0.1 through its bridge, so a credential presented from
 * anywhere else, or through a proxy that names a client or itself, is refused
 * before it is looked at. A reverse proxy on this machine that forwards to the
 * loopback port and adds none of those headers cannot be told from a direct
 * call; the credential's narrow reach is what covers that case.
 *
 * A live credential is never held back by the limiter: it is 32 random bytes
 * and needs no guard against guessing, and every harness on this machine
 * shares the loopback address, so one local process sending bad tokens must
 * not lock the others out. Only a token nobody minted is gated and counted, on
 * a scope of its own so it never locks a key out; a revoked one is refused
 * without counting, since a harness Player One stopped may still present it.
 */
function authenticateHarnessSession(req: IncomingMessage, res: ServerResponse, token: string): McpPrincipal | null {
  const remoteAddress = req.socket?.remoteAddress;
  if (!isDirectLoopbackRequest(req) || !remoteAddress) {
    sendUnauthorized(res);
    return null;
  }
  const verdict = resolveHarnessSessionToken(token);
  if (verdict.kind === "live") {
    return { kind: "harness-session", session: verdict.principal };
  }
  if (verdict.kind === "unknown") {
    const limiter = mcpLimiters().failedAuth;
    const limit = limiter.check(remoteAddress, HARNESS_SESSION_AUTH_SCOPE);
    if (!limit.allowed) {
      sendGatewayAuthFailure(res, {
        ok: false,
        reason: "rate_limited",
        rateLimited: true,
        retryAfterMs: limit.retryAfterMs,
      });
      return null;
    }
    limiter.recordFailure(remoteAddress, HARNESS_SESSION_AUTH_SCOPE);
  }
  sendUnauthorized(res);
  return null;
}

/** Headers by which a proxy names a client, or itself, in front of the gateway. */
const FORWARDING_HEADERS = [
  "forwarded",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-proto",
  "x-forwarded-server",
  "x-real-ip",
  "x-client-ip",
  "true-client-ip",
  "cf-connecting-ip",
  "cdn-loop",
];

/** A request from a loopback socket, to a loopback host, naming no client beyond the socket. */
function isDirectLoopbackRequest(req: IncomingMessage): boolean {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) {
    return false;
  }
  if (FORWARDING_HEADERS.some((header) => req.headers[header] !== undefined)) {
    return false;
  }
  const host = resolveHostName(typeof req.headers.host === "string" ? req.headers.host : undefined);
  return Boolean(host) && isLoopbackHost(host);
}

/** The route's handler, as `registerCoreHttpRoute` takes it. */
export async function mcpHttpHandler(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  try {
    return await handleMcpHttpRequest(req, res);
  } catch (error) {
    log.warn(`evt=mcp_request_failed error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`);
    if (!res.headersSent && !res.writableEnded) {
      sendJson(res, 500, { jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } });
    }
    return true;
  }
}
