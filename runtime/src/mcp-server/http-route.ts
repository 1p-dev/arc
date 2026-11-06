import type { IncomingMessage, ServerResponse } from "node:http";
import { MCP_SCOPES } from "../canon/api-key-scopes.js";
import { loadConfig } from "../config/config.js";
import { type AuthRateLimiter, createAuthRateLimiter, type RateLimitCheckResult } from "../gateway/auth-rate-limit.js";
import { authorizeHttpGatewayConnect } from "../gateway/auth.js";
import { sendGatewayAuthFailure, sendJson, sendMethodNotAllowed, sendUnauthorized } from "../gateway/http-common.js";
import { getBearerToken } from "../gateway/http-utils.js";
import { isPrivateOrLoopbackHost, isTrustedProxyAddress, resolveHostName } from "../gateway/net.js";
import { readJsonBodyWithLimit } from "../infra/http-body.js";
import { reconstructForwardedRequestUrl } from "../infra/net/forwarded-request-url.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { MCP_BUDGET } from "./budget.js";
import { isHarnessKey } from "./caller.js";

/**
 * `/mcp`: one endpoint and one key for a coding harness (private-repo/1p/plans/easy-mcp/PLAN.md,
 * "Endpoint"). A core route with `auth: "plugin"`, so this handler does its
 * own refusals, as the A2A and webhook routes do.
 *
 * In order, and each before anything costs more: POST only (405); an `ek_`
 * key with an MCP scope and a contact, or one identical 401 whatever was
 * wrong with it, failures counted per address; the key's request budget
 * (429); the body cap (413); the per-tool caps (429). Only then is the MCP
 * half loaded (`server.runtime.ts`), on the first request rather than at boot.
 */
export const MCP_HTTP_PATH = "/mcp";

const log = createSubsystemLogger("mcp");

/**
 * Limiter scopes, named here so no caller invents one by typo. Failed
 * authentications are counted by the key check itself, on its own limiter.
 */
const REQUEST_SCOPE = "mcp-request";
const toolScope = (tool: string) => `mcp-tool:${tool}`;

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

function declaredBodyBytes(req: IncomingMessage): number | null {
  const raw = req.headers["content-length"];
  const parsed = typeof raw === "string" ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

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
  const auth = await authorizeHttpGatewayConnect({
    connectAuth: token ? { token, password: token } : null,
    req,
    ...network,
    rateLimiter: mcpLimiters().failedAuth,
    requiredApiKeyScope: MCP_SCOPES,
    allowGatewayAuth: false,
  });
  if (!auth.ok || !auth.apiKey || !isHarnessKey(auth.apiKey)) {
    // One answer for a missing, unknown, revoked, expired or non-MCP key, so
    // the response says nothing about which it was.
    if (auth.rateLimited) {
      sendGatewayAuthFailure(res, auth);
    } else {
      sendUnauthorized(res);
    }
    return true;
  }
  const key = auth.apiKey;

  const requestBudget = spend(mcpLimiters().requests, key.id, REQUEST_SCOPE);
  if (!requestBudget.allowed) {
    log.info(`evt=mcp_request_budget_spent key=${key.id} retryAfterMs=${requestBudget.retryAfterMs}`);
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
    const toolBudget = spend(toolLimiter(tool, cap), key.id, toolScope(tool));
    if (!toolBudget.allowed) {
      log.info(`evt=mcp_tool_budget_spent key=${key.id} tool=${tool} retryAfterMs=${toolBudget.retryAfterMs}`);
      sendOverBudget(
        res,
        toolBudget.retryAfterMs,
        `This key called ${tool} more than ${cap} times in a minute. Wait before calling it again.`,
      );
      return true;
    }
  }

  const { serveMcpRequest } = await import("./server.runtime.js");
  await serveMcpRequest({ req, res, body: body.value, key, origin: mcpRequestOrigin(req, network.trustedProxies) });
  return true;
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
