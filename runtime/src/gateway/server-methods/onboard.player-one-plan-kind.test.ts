// Player One AI (A-1201-11, trust review of #782, P1-2): the Accounts page and the pickers read a row's kind off the
// row's own facts (ui/src/lib/providerAccountKind.ts, the UI copy of canon/account-kind.ts). A plan account's row says
// Included; an operator's own Player One Provider key beside it still says API. Keyed on the plan account's profile id.
import { describe, expect, it } from "vitest";
import type { OnboardStatus } from "../../agents/auth-profiles/onboard-status.js";
import { accountKindOf, type BillingFacts } from "../../canon/account-kind.js";
import { PLAYER_ONE_PROVIDER_ID, PLAYER_ONE_TRIAL_PROVIDER_ID } from "../../canon/player-one-plans.js";
import { withCatalogueAccounts } from "./onboard.js";

// T-1207 two extensions: a trial plan account is Player One Trial's; the operator's own key stays Player One Provider's.
const TRIAL = PLAYER_ONE_TRIAL_PROVIDER_ID;
const P1 = PLAYER_ONE_PROVIDER_ID;

/** The UI's rule over one row (`rowBillingFacts`, `rowCredentialFacts`), here through the canon it is pinned to. */
function kindOf(row: Record<string, unknown>) {
  const facts: BillingFacts = {
    ...(row.catalogueBilling ? { billing: row.catalogueBilling as { perToken: boolean; plan: boolean } } : {}),
    ...(row.catalogueAccount ? { account: row.catalogueAccount as BillingFacts["account"] } : {}),
    ...(row.catalogueIncluded === true ? { included: true } : {}),
  };
  return accountKindOf(facts, { signIn: false, onPlan: row.accountPlan === true, declinedPlan: false, apiKey: true });
}

describe("onboard.status rows of Player One Provider", () => {
  it("say Included for a plan account and API for the operator's own key", () => {
    const rows = withCatalogueAccounts({
      providers: [
        { id: `${TRIAL}:plan-trial`, provider: TRIAL, source: "profile", type: "api_key", providerSwitchedOff: false },
        { id: `${P1}:default`, provider: P1, source: "profile", type: "api_key", providerSwitchedOff: false },
        {
          id: `${TRIAL}:plan-other`,
          provider: "cliproxy",
          source: "profile",
          type: "api_key",
          providerSwitchedOff: false,
        },
      ],
    } as unknown as OnboardStatus).providers as unknown as Array<Record<string, unknown>>;
    expect(rows.map((row) => [row.id, kindOf(row)])).toEqual([
      [`${TRIAL}:plan-trial`, "included"],
      [`${P1}:default`, "api"],
      [`${TRIAL}:plan-other`, "api"],
    ]);
  });
});
