import type { GatewayClient } from "@/gateway/client";
import type { TestState } from "@/components/routing-list/types";

/** One Test's state on an admin model page: the routing row's own. */
export type ModelTestState = TestState;

/**
 * The call behind a Test button on an admin model page. Each page asks its own
 * probe method (`judge.probe`, `embedding.probe`), and each answers `{ result }`
 * with the model's own answer or the reason it could not answer. A call the
 * runtime refuses (a missing scope, a rate limit) or that never reaches it is
 * "The test could not run"; what the model's answer says is the page's to
 * read (`read`).
 */

/** The tooltip on a Test button for a provider that cannot be used, when the page has no more specific reason. */
export const NOT_USABLE_TEST_REASON = "This provider can't be used right now.";

export function failedTest(title: string, message: string, kind?: string): ModelTestState {
  return { status: "fail", title, message, ...(kind ? { kind } : {}) };
}

export async function runModelTest<R>(
  gateway: GatewayClient,
  method: string,
  params: Record<string, unknown>,
  read: (result: R) => ModelTestState,
): Promise<ModelTestState> {
  try {
    const response = (await gateway.request(method, params)) as {
      ok: boolean;
      payload?: { result?: R };
      error?: { message?: string };
    };
    if (!response.ok) {
      return failedTest("The test could not run", response.error?.message ?? "The runtime refused it.");
    }
    const result = response.payload?.result;
    if (!result) {
      return failedTest("The test could not run", "The runtime sent no result.");
    }
    return read(result);
  } catch (err) {
    return failedTest("The test could not run", err instanceof Error ? err.message : String(err));
  }
}
