import {
  ACCOUNT_TEST_DEADLINE_MS,
  type AccountTestFailure,
  type AccountTestResult,
} from "../../agents/providers/account-test/contract.js";
import { countWords } from "../../agents/providers/account-test/http.js";
import { TimeoutError, withTimeout } from "../../infra/timeout.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { addableProvider } from "../registry.js";
import { listAccountServerSpaces } from "./open.js";
import { requireStoredMemoryAccount } from "./views.js";

/**
 * Test on a memory account (the Accounts page's Memory group): its own check,
 * the one adding it made. It lists the spaces its key can reach, which proves
 * the address and the key together and changes nothing.
 */

/** What each of the memory providers' refusals means for a test. */
const FAILURES: Readonly<Record<string, AccountTestFailure>> = {
  fold_space_token_refused: "auth",
  fold_space_not_permitted: "auth",
  fold_space_busy: "rate_limit",
  fold_space_unavailable: "unreachable",
  fold_server_unavailable: "unreachable",
  memory_account_listing_timed_out: "timeout",
};

/**
 * Throws `memory_account_not_found` for an id that names no added account of
 * `provider`; every other failure is the answer.
 */
export async function testMemoryAccount(
  params: { provider: string; id: unknown },
  now: () => number = Date.now,
): Promise<AccountTestResult> {
  const account = requireStoredMemoryAccount(params.id);
  const provider = addableProvider(account.provider);
  if (!provider || account.provider !== params.provider) {
    throw new FoldSourcesError("memory_account_not_found", "That memory account was not found.");
  }
  const { noun } = provider.spaces;
  const key = provider.added.connect === "token" ? "token" : "key";
  const method = `Listed the ${noun.many} its ${key} can reach`;
  const started = now();
  const base = { provider: account.provider, account: account.id, via: "own" as const, method };
  try {
    // The listing takes no signal, so at the deadline the wait ends and the request is left to finish.
    const spaces = await withTimeout(() => listAccountServerSpaces(account.id, account), {
      timeoutMs: ACCOUNT_TEST_DEADLINE_MS,
      label: "the memory account test",
    });
    return {
      ...base,
      ok: true,
      detail: countWords(spaces.length, noun.one, noun.many),
      latencyMs: now() - started,
    };
  } catch (error) {
    const known = error instanceof FoldSourcesError;
    const timedOut = TimeoutError.is(error);
    return {
      ...base,
      ok: false,
      reason: timedOut ? "timeout" : ((known ? FAILURES[error.code] : undefined) ?? "failed"),
      message: known
        ? error.message
        : timedOut
          ? "The memory provider did not answer in time."
          : "The memory provider could not be asked.",
      latencyMs: now() - started,
    };
  }
}
