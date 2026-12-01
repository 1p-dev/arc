import type { ProviderIssue } from "../../../shared/provider-issue.js";
import type { RouterCapabilityReport } from "../router-provider.types.js";

/**
 * The account test contract: every provider says how one of its accounts is
 * tested, and Test on the Accounts page runs that test (operator, 2026-11-15:
 * "each provider should offer its test itself ... just a method to see if the
 * api key or auth works, or model if it has one, or url if nothing else").
 *
 * Before this, Test asked the model list for the provider's cheapest chat
 * model and sent it one line, so a provider with no chat model (Brave Search,
 * Exa, ElevenLabs, Voyage) answered "No models found" and was never tested.
 *
 * Which test runs, in order (`run.ts`):
 *   1. a provider with a chat model: one short chat with its cheapest chat
 *      row, pinned to the account (it proves the key, the plan and the
 *      billing, which a free key check cannot);
 *   2. the provider's own test, offered by the plugin that speaks to it
 *      (`testAccount` on its web search, speech, media or image provider) or,
 *      for a provider with no plugin, beside the core code that calls it
 *      (`core-tests.ts`): a free key check where the API has one, else the
 *      cheapest real call of its kind;
 *   3. a check that its address answers, with no key sent, said as such.
 *
 * Every answer says which test ran (`method`), pass or fail, and a failure
 * carries the provider's own words, made safe for a browser: the key the test
 * used is struck out before anything leaves the runtime, and no key or message
 * reaches a log.
 */

/** Why a test failed: a closed set, read as a value and never as a sentence. */
export const ACCOUNT_TEST_FAILURES = [
  /** The provider refused the key or the sign-in. */
  "auth",
  /** The provider refused for payment: out of credit, or a spend limit. */
  "billing",
  /** The provider asked to slow down. */
  "rate_limit",
  /** No answer inside the deadline. */
  "timeout",
  /** The address could not be reached at all. */
  "unreachable",
  /** The account cannot be tested as it stands: its key does not resolve, or it is a sign-in where a key is needed. */
  "unavailable",
  /** Any other failure: the provider's words say which. */
  "failed",
] as const;
export type AccountTestFailure = (typeof ACCOUNT_TEST_FAILURES)[number];

/** The account a provider's own test runs on: its key and endpoint, pinned to that one account. */
export type AccountTestConnection = { apiKey: string; baseUrl?: string };

export type AccountTestContext = {
  connection: AccountTestConnection;
  /** Ends the request at the test's deadline. */
  signal: AbortSignal;
  /** The same deadline in whole seconds, for a request helper that takes a timeout instead of a signal. */
  timeoutSeconds: number;
};

/** What a provider's own test answers. `method` says which test ran, always, pass or fail. */
export type AccountTestOutcome =
  | { ok: true; method: string; detail?: string }
  | { ok: false; method: string; reason: AccountTestFailure; message: string };

/**
 * A provider's own test of one account. Answers `undefined` when it has no
 * test for this connection (an endpoint of the operator's own that its check
 * cannot be sent to), and the address check runs instead.
 */
export type ProviderAccountTest = (ctx: AccountTestContext) => Promise<AccountTestOutcome | undefined>;

/** Which test ran: a chat with its cheapest model, the provider's own, or a check of its address. */
export type AccountTestVia = "chat" | "own" | "address";

/** What `providers.testAccount` answers: the outcome, timed, with the account named. */
export type AccountTestResult = {
  ok: boolean;
  provider: string;
  /** The account tested: an auth-profile id, or a memory account's id. Absent for a row with no stored account. */
  account?: string;
  via: AccountTestVia;
  /** Which test ran, in one sentence: "Ran a 1-result Brave search". */
  method: string;
  /** What a passing test found: "1 result", "24 voices". */
  detail?: string;
  latencyMs: number;
  reason?: AccountTestFailure;
  /** The provider's own words on a failure, with the key struck out. */
  message?: string;
  /** A chat test: the model it talked to, as `provider/model`. */
  model?: string;
  /** A chat test's failure as the Accounts page presents provider failures. */
  issue?: ProviderIssue;
  /** Live router capability probe report when the provider exposes `probeRouterCapabilities`. */
  routerCapabilities?: RouterCapabilityReport;
  /** Plain-language notices describing any degraded or dropped router capabilities. */
  notices?: string[];
};

/** The deadline of one test: an interactive button says "timed out" in seconds. */
export const ACCOUNT_TEST_DEADLINE_MS = 15_000;
