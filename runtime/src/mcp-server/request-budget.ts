/**
 * The budgets every request to Arc's MCP spends, whichever door it came in by: `/mcp` over HTTP for an `ek_` key
 * (`http-route.ts`), or a harness session's message answered inside the gateway (`harness-session/in-process.ts`).
 * The numbers are `budget.ts`'s; this module only counts against them, on limiters built on first use.
 *
 * A key is counted by its id. A harness session is counted by its session key, which outlives each credential minted
 * for it, and every session one starter runs shares that starter's `manager_respond` budget.
 */

import { type AuthRateLimiter, createAuthRateLimiter, type RateLimitCheckResult } from "../gateway/auth-rate-limit.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { MCP_BUDGET } from "./budget.js";
import type { McpPrincipal } from "./caller.js";
import { calledToolNames } from "./json-rpc-body.js";

const log = createSubsystemLogger("mcp");

/**
 * Limiter scopes, named here so no caller invents one by typo. Failed
 * authentications are counted by the key check itself, on its own limiter.
 */
const REQUEST_SCOPE = "mcp-request";
const toolScope = (tool: string) => `mcp-tool:${tool}`;
/** `manager_respond` calls counted by the starter they reach, across every harness session it started. */
const STARTER_SCOPE = "mcp-starter:manager_respond";

// Built on first use, never at module scope: a limiter starts an interval.
type Limiters = { failedAuth: AuthRateLimiter; requests: AuthRateLimiter; tools: Map<string, AuthRateLimiter> };
let limiters: Limiters | null = null;

/** The limiters, the failed-authentication one included, which only the HTTP door counts on. */
export function mcpLimiters(): Limiters {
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

/**
 * What the budgets count a principal by, and how the logs name it (an id,
 * never a secret). `starterSessionKey` is the chat its `manager_respond`
 * reaches, for the per-starter cap: a harness session's starter, so every
 * harness one session started shares it.
 */
export function mcpCallerOf(principal: McpPrincipal): { budgetId: string; who: string; starterSessionKey?: string } {
  switch (principal.kind) {
    case "key":
      return { budgetId: principal.key.id, who: `key=${principal.key.id}` };
    case "harness-session":
      return {
        budgetId: principal.session.sessionKey,
        who: `credential=${principal.session.credentialId}`,
        starterSessionKey: principal.session.starterSessionKey,
      };
  }
}

export type McpBudgetVerdict = { ok: true } | { ok: false; retryAfterMs: number; message: string };

/** Spends one request of the principal's budget, before the body is read. */
export function spendMcpRequestBudget(principal: McpPrincipal): McpBudgetVerdict {
  const { budgetId, who } = mcpCallerOf(principal);
  const requestBudget = spend(mcpLimiters().requests, budgetId, REQUEST_SCOPE);
  if (requestBudget.allowed) {
    return { ok: true };
  }
  log.info(`evt=mcp_request_budget_spent ${who} retryAfterMs=${requestBudget.retryAfterMs}`);
  return {
    ok: false,
    retryAfterMs: requestBudget.retryAfterMs,
    message: `This key made more than ${MCP_BUDGET.requestsPerKey} requests in a minute. Wait before trying again.`,
  };
}

/** Spends each tool the body calls against that tool's cap; the first one spent refuses it. */
export function spendMcpToolBudgets(principal: McpPrincipal, body: unknown): McpBudgetVerdict {
  const { budgetId, who, starterSessionKey } = mcpCallerOf(principal);
  for (const tool of calledToolNames(body)) {
    const cap = MCP_BUDGET.toolCallsPerKey[tool];
    if (cap === undefined) {
      continue;
    }
    const toolBudget = spend(toolLimiter(tool, cap), budgetId, toolScope(tool));
    if (!toolBudget.allowed) {
      log.info(`evt=mcp_tool_budget_spent ${who} tool=${tool} retryAfterMs=${toolBudget.retryAfterMs}`);
      return {
        ok: false,
        retryAfterMs: toolBudget.retryAfterMs,
        message: `This key called ${tool} more than ${cap} times in a minute. Wait before calling it again.`,
      };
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
        return {
          ok: false,
          retryAfterMs: starterBudget.retryAfterMs,
          message: `The sessions this session's starter runs called ${tool} more than ${starterCap} times in a minute. Wait before calling it again.`,
        };
      }
    }
  }
  return { ok: true };
}
