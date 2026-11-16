import { useState } from "react";
import { TestButton, TestResult } from "@/components/routing-list/TestControl";
import type { TestState } from "@/components/routing-list/types";
import { testAccount } from "@/gateway/accountTest";
import { accountTestState } from "./account-test-state";
import { useGateway } from "@/gateway/hooks";

/**
 * Test for one account where a row or a window shows it outside the Accounts
 * list (the account window, a memory account's row): the routing list's quiet
 * Test button and its answer, over the one call every account's Test makes
 * (`providers.testAccount`). The answer says which test ran, what it found and
 * the time, or why it failed in the provider's own words.
 */

export function AccountTestControl({
  provider,
  account,
  label,
  className,
}: {
  provider: string;
  /** The auth-profile id, or a memory account's id. */
  account: string;
  /** Names the button for assistive technology: "Test Fold". */
  label: string;
  className?: string;
}) {
  const gateway = useGateway();
  const [state, setState] = useState<TestState | undefined>(undefined);
  const run = async () => {
    setState({ status: "testing" });
    try {
      setState(accountTestState(await testAccount(gateway, { provider, account })));
    } catch (error) {
      setState({ status: "fail", title: "The test could not run", message: error instanceof Error ? error.message : String(error) });
    }
  };
  return (
    <div className={className} data-account-test={state?.status ?? "idle"}>
      <TestButton label={label} state={state} onTest={() => void run()} />
      {state && state.status !== "testing" ? (
        <div className="min-w-0 flex-1 pt-1.5 text-xs text-muted-foreground">
          <TestResult state={state} />
        </div>
      ) : null}
    </div>
  );
}
