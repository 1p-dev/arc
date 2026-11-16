import type { GatewayClient } from "@/gateway/client";
import type { ProviderIssue } from "@/gateway/providerUsage";

/**
 * Test on an account: `providers.testAccount`, the one call behind every
 * account's Test, AI accounts and memory accounts alike. The provider decides
 * how its account is tested (the runtime's account-test/contract.ts): a short
 * chat with its cheapest chat model, its own check (a free key check such as
 * Tavily's /usage, or the cheapest real call such as Brave's 1-result search),
 * or whether its address answers. The answer always says which test ran.
 */

/** Why a test failed: the runtime's closed set. */
export type AccountTestReason = "auth" | "billing" | "rate_limit" | "timeout" | "unreachable" | "unavailable" | "failed";

/** The runtime's answer, as `providers.testAccount` sends it. */
export type AccountTestResult = {
  ok: boolean;
  provider: string;
  account?: string;
  /** Which test ran: a chat with its cheapest model, the provider's own, or a check of its address. */
  via: "chat" | "own" | "address";
  /** Which test ran, in one sentence: "Ran a 1-result Brave search". */
  method: string;
  /** What a passing test found: "1 result", "24 voices". */
  detail?: string;
  latencyMs: number;
  reason?: AccountTestReason;
  /** The provider's own words on a failure, the key struck out. */
  message?: string;
  /** A chat test: the model it talked to. */
  model?: string;
  /** A chat test's failure as the page presents provider failures. */
  issue?: ProviderIssue;
};

/** What each failure kind means to the person reading it, for a failure with no presented issue. */
export const ACCOUNT_TEST_FAILURE_TITLES: Record<AccountTestReason, string> = {
  auth: "The key was refused",
  billing: "The account can't pay for it",
  rate_limit: "Rate limited right now",
  timeout: "Not answering right now",
  unreachable: "Couldn't reach it",
  unavailable: "Can't test this account right now",
  failed: "The test failed",
};

/** The title of a failed test: the presented issue's, else its kind's. */
export function accountTestFailureTitle(result: AccountTestResult): string {
  return result.issue?.title ?? ACCOUNT_TEST_FAILURE_TITLES[result.reason ?? "failed"] ?? ACCOUNT_TEST_FAILURE_TITLES.failed;
}

/** "Ran a 1-result Brave search · 1 result · 412 ms": a passing test in one line. */
export function accountTestPassLine(result: Pick<AccountTestResult, "method" | "detail" | "latencyMs">): string {
  return [result.method, result.detail, `${Math.round(result.latencyMs)} ms`].filter(Boolean).join(" · ");
}

/**
 * Runs one account's test. Throws when the call itself could not run (a
 * refused request, no answer); a test that ran and failed is a result with
 * `ok: false`.
 */
export async function testAccount(
  gateway: GatewayClient,
  params: { provider: string; account?: string },
): Promise<AccountTestResult> {
  const response = (await gateway.request("providers.testAccount", {
    provider: params.provider,
    ...(params.account ? { account: params.account } : {}),
  })) as { ok: boolean; payload?: { result?: AccountTestResult }; error?: { message?: string } };
  if (!response.ok) {
    throw new Error(response.error?.message ?? "The runtime refused the test.");
  }
  const result = response.payload?.result;
  if (!result || typeof result.method !== "string") {
    throw new Error("The runtime sent no result.");
  }
  return result;
}
