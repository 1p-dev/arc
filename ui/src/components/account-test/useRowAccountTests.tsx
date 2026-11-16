import { useCallback, useState, type ReactNode } from "react";
import { TestButton, TestResult } from "@/components/routing-list/TestControl";
import { testAnswered } from "@/components/routing-list/test-state";
import type { TestState } from "@/components/routing-list/types";
import { testAccount } from "@/gateway/accountTest";
import { useGateway } from "@/gateway/hooks";
import type { PurposeListRow } from "@/gateway/modelPurposesApi";
import { listRowProviderTitle } from "@/components/settings/model-lists/purposes";
import { accountTestState } from "./account-test-state";

/**
 * Test on a kind page's row that runs on an account (the Web Search, Image
 * Models and Voice Models pages): the Accounts page's own Test, the one call
 * every account's Test makes (`providers.testAccount`), on the row's provider.
 * The runtime tests the account that would serve a call now, so the row names
 * no account. The provider decides how it is tested and the row's status line
 * says which test ran: its own check, a short chat with its cheapest model, or
 * only whether its address answers. It never makes a real image or a real
 * voice. Pass `controls` as the list's `renderControls` and `status` as its
 * `renderStatus`.
 */

/** A row has an account to test when it runs on one and that account is not why it cannot serve. */
export function rowHasTestableAccount(row: PurposeListRow): boolean {
  return Boolean(row.accountKind) && (row.usable || Boolean(row.ignored));
}

export function useRowAccountTests() {
  const gateway = useGateway();
  // Each row's last Test, by the row's key.
  const [tests, setTests] = useState<Record<string, TestState>>({});

  const test = useCallback(
    async (row: PurposeListRow) => {
      setTests((prev) => ({ ...prev, [row.key]: { status: "testing" } }));
      let outcome: TestState;
      try {
        outcome = accountTestState(await testAccount(gateway, { provider: row.provider }));
      } catch (err) {
        outcome = { status: "fail", title: "The test could not run", message: err instanceof Error ? err.message : String(err) };
      }
      setTests((prev) => ({ ...prev, [row.key]: outcome }));
    },
    [gateway],
  );

  /** The Test button, for a row that runs on an account. A row whose account cannot serve says why on its own line. */
  const controls = (row: PurposeListRow): ReactNode =>
    rowHasTestableAccount(row) ? (
      <TestButton label={`Test ${row.name}, ${listRowProviderTitle(row)}`} state={tests[row.key]} onTest={() => void test(row)} />
    ) : null;

  /** The test's answer, on the row's status line. */
  const status = (row: PurposeListRow): ReactNode => {
    const state = tests[row.key];
    return testAnswered(state) ? <TestResult state={state} /> : null;
  };

  return { controls, status };
}
