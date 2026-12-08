import { formatErrorMessage } from "../../../infra/errors.js";
import type { AccountTestOutcome } from "./contract.js";

/**
 * The last resort of an account test: whether the provider's address answers
 * at all, for a provider that offers no test of its own and has no chat model
 * to talk to. No key is sent, so this proves the address and nothing about the
 * key, and its sentence says exactly that.
 */

export const ADDRESS_CHECK_METHOD = "This provider has no test of its own; checked that its address answers";

/** The method line when there is no address either, so nothing was checked at all. */
export const NO_ADDRESS_METHOD =
  "This provider has no test of its own and no address on record, so nothing was checked";

/** One keyless GET of the provider's address. Any HTTP answer, a 401 or a 404 included, means it answers. */
export async function checkProviderAddress(
  endpoint: string | undefined,
  params: { signal: AbortSignal; fetchFn?: typeof fetch },
): Promise<AccountTestOutcome> {
  if (!endpoint?.trim()) {
    return {
      ok: false,
      method: NO_ADDRESS_METHOD,
      reason: "unavailable",
      message: "Arc knows no address for this provider, so there is nothing to check.",
    };
  }
  try {
    const response = await (params.fetchFn ?? fetch)(endpoint.trim(), {
      method: "GET",
      redirect: "manual",
      signal: params.signal,
    });
    // The body is never read: only that something answered.
    await response.body?.cancel().catch(() => {});
    return { ok: true, method: ADDRESS_CHECK_METHOD, detail: `It answered with HTTP ${response.status}` };
  } catch (error) {
    const timedOut = params.signal.aborted;
    return {
      ok: false,
      method: ADDRESS_CHECK_METHOD,
      reason: timedOut ? "timeout" : "unreachable",
      message: timedOut ? "The address did not answer in time." : formatErrorMessage(error),
    };
  }
}
