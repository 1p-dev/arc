import { isPlayerOnePlanAccount } from "../../../canon/player-one-plans.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { TimeoutError, withTimeout } from "../../../infra/timeout.js";
import { safeFailureMessage } from "../../../logging/safe-failure-message.js";
import type { ProviderIssue } from "../../../shared/provider-issue.js";
import type { ProviderAccountProbeResult, ProviderProbeStatus } from "../account-probe.js";
import { connectionProviderName } from "../provider-access-message.js";
import type { ProviderAccess } from "../provider-access.js";
import type { RouterCapabilityReport } from "../router-provider.types.js";
import { ADDRESS_CHECK_METHOD } from "./address.js";
import type {
  AccountTestFailure,
  AccountTestOutcome,
  AccountTestResult,
  AccountTestVia,
  ProviderAccountTest,
} from "./contract.js";

/**
 * Runs the test of one account, choosing it in the contract's order
 * (`contract.ts`): a chat with the provider's cheapest chat model, else the
 * provider's own test on the account's key, else a check of its address.
 * Every effect is a dependency, so the choice is tested without a network.
 */

/** The account a test is for. */
export type AccountTestTarget = {
  provider: string;
  /** The auth-profile id; absent for a row with no stored account (an endpoint that runs with no key). */
  account?: string;
};

/** A chat test's answer: the account probe's, with the failure as the Accounts page presents it. */
export type ChatTestAnswer = ProviderAccountProbeResult & { issue?: ProviderIssue };

export type AccountTestDeps = {
  /** The model a chat test talks to: the provider's cheapest chat row (under the provider id its catalogue uses), or none. */
  chatModel: (provider: string) => { provider: string; model: string } | undefined;
  /** One short chat on that model, pinned to the account (`providers.probe`'s own path). */
  chatTest: (params: { provider: string; model: string; account?: string }) => Promise<ChatTestAnswer>;
  /** The provider's own test, when its plugin or its core code offers one. */
  ownTest: (provider: string) => ProviderAccountTest | undefined;
  /** The key and endpoint of exactly this account (`resolveAccountConnection`). */
  connection: (provider: string, account: string) => Promise<ProviderAccess>;
  /** Whether the provider's address answers, with no key sent. */
  address: (provider: string, signal: AbortSignal) => Promise<AccountTestOutcome>;
  /** Optional router capability probe for multi-wire router providers. */
  routerProbe?: (provider: string, account?: string) => Promise<RouterCapabilityReport | undefined>;
  now: () => number;
  deadlineMs: number;
};

export const CHAT_TEST_METHOD_PREFIX = "Sent a one-line chat to";

const CHAT_FAILURES: Record<ProviderProbeStatus, AccountTestFailure | undefined> = {
  ok: undefined,
  auth: "auth",
  rate_limit: "rate_limit",
  billing: "billing",
  timeout: "timeout",
  format: "failed",
  unknown: "failed",
};

/**
 * A failed chat test's line: the presented advice, then the reason Arc logged (T-1209). The generic advice ("review
 * the diagnostic detail") named a detail that only the account window's Details toggle showed, so a row's Test read
 * "Claude request failed" with no reason while the log had one.
 */
function chatFailureMessage(answer: ChatTestAnswer): string | undefined {
  const advice = answer.issue?.message ?? answer.error;
  const detail = answer.issue?.detail;
  if (!detail || !advice || advice.includes(detail)) {
    return advice ?? detail;
  }
  return `${advice} ${/[.!?]$/u.test(detail) ? detail : `${detail}.`}`;
}

/** The account window reads the issue's message first: it carries the logged reason too, and Details no longer repeats it. */
function withReasonInMessage(issue: ProviderIssue, message: string | undefined): ProviderIssue {
  if (!message || !issue.detail || !message.includes(issue.detail) || issue.message.includes(issue.detail)) {
    return issue;
  }
  const { detail: _shown, ...rest } = issue;
  return { ...rest, message };
}

function chatResult(target: AccountTestTarget, answer: ChatTestAnswer): AccountTestResult {
  const ok = answer.status === "ok";
  const message = chatFailureMessage(answer);
  return {
    ok,
    provider: target.provider,
    ...(target.account ? { account: target.account } : {}),
    via: "chat",
    method: `${CHAT_TEST_METHOD_PREFIX} ${answer.model}`,
    latencyMs: answer.latencyMs,
    model: answer.model,
    ...(ok ? {} : { reason: CHAT_FAILURES[answer.status] ?? "failed" }),
    ...(!ok && message ? { message } : {}),
    ...(answer.issue ? { issue: withReasonInMessage(answer.issue, message) } : {}),
  };
}

/** Why the account's own key cannot be handed to its test, in the words a row shows. */
function connectionRefusal(provider: string, reason: Exclude<ProviderAccess, { ok: true }>["reason"]): string {
  const name = connectionProviderName(provider);
  if (reason === "needs-api-key") {
    return `This account is a sign-in, and ${name}'s test needs an API key.`;
  }
  if (reason === "not-connected") {
    return `That ${name} account is no longer connected.`;
  }
  return `Arc could not read this account's key for ${name}.`;
}

/** Runs one test under the deadline: a hung request ends as `timeout`, a thrown one as `unreachable`. */
async function underDeadline(
  run: (signal: AbortSignal) => Promise<AccountTestOutcome | undefined>,
  deps: Pick<AccountTestDeps, "deadlineMs">,
  method: string,
): Promise<AccountTestOutcome | undefined> {
  try {
    // withTimeout answers at the deadline even when the test ignores its signal.
    return await withTimeout(run, { timeoutMs: deps.deadlineMs, label: "the account test" });
  } catch (error) {
    return TimeoutError.is(error)
      ? { ok: false, method, reason: "timeout", message: "The provider did not answer in time." }
      : { ok: false, method, reason: "unreachable", message: formatErrorMessage(error) };
  }
}

function timed(
  target: AccountTestTarget,
  via: AccountTestVia,
  outcome: AccountTestOutcome,
  latencyMs: number,
  keys: readonly string[] = [],
): AccountTestResult {
  return {
    ok: outcome.ok,
    provider: target.provider,
    ...(target.account ? { account: target.account } : {}),
    via,
    method: outcome.method,
    latencyMs,
    ...(outcome.ok
      ? outcome.detail
        ? { detail: safeFailureMessage(outcome.detail, { keys }) }
        : {}
      : { reason: outcome.reason, message: safeFailureMessage(outcome.message, { keys }) }),
  };
}

async function attachRouterCapabilities(
  target: AccountTestTarget,
  result: AccountTestResult,
  deps: Pick<AccountTestDeps, "routerProbe">,
): Promise<AccountTestResult> {
  // The probe sends the account's key to `/v1/models`; a Player One AI plan's key never goes there (trust review of
  // #774, P1-1), so its Test is the chat test alone.
  if (!deps.routerProbe || isPlayerOnePlanAccount(target.account)) {
    return result;
  }
  try {
    const report = await deps.routerProbe(target.provider, target.account);
    if (!report) {
      return result;
    }
    return {
      ...result,
      routerCapabilities: report,
      ...(report.notices.length > 0 ? { notices: report.notices } : {}),
    };
  } catch {
    return result;
  }
}

/** The test of one account, in the contract's order. Never throws for a failed test: the failure is the answer. */
export async function runAccountTest(target: AccountTestTarget, deps: AccountTestDeps): Promise<AccountTestResult> {
  const chat = deps.chatModel(target.provider);
  if (chat) {
    const result = chatResult(target, await deps.chatTest({ ...chat, account: target.account }));
    return await attachRouterCapabilities(target, result, deps);
  }

  const own = target.account ? deps.ownTest(target.provider) : undefined;
  if (own && target.account) {
    const started = deps.now();
    const access = await deps.connection(target.provider, target.account);
    if (!access.ok) {
      const result = timed(
        target,
        "own",
        {
          ok: false,
          method: `Tested this ${connectionProviderName(target.provider)} account`,
          reason: "unavailable",
          message: access.message ?? connectionRefusal(target.provider, access.reason),
        },
        deps.now() - started,
      );
      return await attachRouterCapabilities(target, result, deps);
    }
    const connection = { apiKey: access.apiKey, ...(access.baseUrl ? { baseUrl: access.baseUrl } : {}) }; // secret-scan-ok: the seam's key passed on, no literal
    const outcome = await underDeadline(
      (signal) => own({ connection, signal, timeoutSeconds: Math.max(1, Math.ceil(deps.deadlineMs / 1000)) }),
      deps,
      `Tested this ${connectionProviderName(target.provider)} account`,
    );
    if (outcome) {
      const result = timed(target, "own", outcome, deps.now() - started, [access.apiKey]);
      return await attachRouterCapabilities(target, result, deps);
    }
  }

  const started = deps.now();
  const outcome = await underDeadline((signal) => deps.address(target.provider, signal), deps, ADDRESS_CHECK_METHOD);
  const result = timed(
    target,
    "address",
    outcome ?? {
      ok: false,
      method: ADDRESS_CHECK_METHOD,
      reason: "failed",
      message: "The address check gave no answer.",
    },
    deps.now() - started,
  );
  return await attachRouterCapabilities(target, result, deps);
}
