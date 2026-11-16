import type { TestState } from "@/components/routing-list/types";
import { accountTestFailureTitle, type AccountTestResult } from "@/gateway/accountTest";

/** An account test's answer as the routing list's status line shows it. */
export function accountTestState(result: AccountTestResult): TestState {
  return result.ok
    ? { status: "ok", model: result.method, latencyMs: result.latencyMs, ...(result.detail ? { answer: result.detail } : {}) }
    : {
        status: "fail",
        title: accountTestFailureTitle(result),
        message: result.message ? `${result.message} (${result.method})` : result.method,
        ...(result.reason ? { kind: result.reason } : {}),
      };
}
