// The account-kind rule has two implementations in packages with no import
// path between them: the canon owner here, read by the models tool, the
// models.purposes lists and the providers tool, and the UI copy in
// ui/src/lib/accountKind.ts, read by every label the UI draws beside a
// provider or account name. If they ever disagreed, a picker could label an
// account "Subscription" while the models tool calls it "API", and the order
// rule (provider-preference.ts) would rank it by one while the label said the
// other. This pin runs both over the same corpus. The UI module is loaded by a
// computed path so the runtime's type-check never follows it out of the
// package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ACCOUNT_KIND_LABELS,
  ACCOUNT_KIND_MEANINGS,
  ACCOUNT_KINDS,
  type AccountKind,
  accountKindOf,
  accountKindTitle,
  type BillingFacts,
  type CredentialFacts,
  impliedBilling,
  providerAccountKind,
} from "./account-kind.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "accountKind.ts");

type UiModule = {
  ACCOUNT_KINDS: readonly AccountKind[];
  ACCOUNT_KIND_LABELS: Record<AccountKind, string>;
  ACCOUNT_KIND_MEANINGS: Record<AccountKind, string>;
  accountKindTitle: (kind: AccountKind) => string;
  impliedBilling: typeof impliedBilling;
  accountKindOf: typeof accountKindOf;
  providerAccountKind: typeof providerAccountKind;
};

let ui: UiModule;

const ACCOUNTS: BillingFacts["account"][] = [
  undefined,
  { plan: "always" },
  { plan: "always", planUnlessDeclined: true },
  { plan: "oauth" },
  { accountPlan: true },
  { plan: "oauth", accountPlan: true },
];
const BILLINGS: BillingFacts["billing"][] = [
  undefined,
  { perToken: true, plan: false },
  { perToken: false, plan: true },
  { perToken: true, plan: true },
];
const FACTS: (BillingFacts | undefined)[] = [
  undefined,
  { included: true },
  ...ACCOUNTS.flatMap((account) =>
    BILLINGS.map(
      (billing): BillingFacts => ({
        ...(billing ? { billing } : {}),
        ...(account ? { account } : {}),
      }),
    ),
  ),
];
const HELD: (CredentialFacts | undefined)[] = [
  undefined,
  ...[false, true].flatMap((signIn) =>
    [false, true].flatMap((onPlan) =>
      [false, true].flatMap((declinedPlan) =>
        [false, true].map((apiKey): CredentialFacts => ({ signIn, onPlan, declinedPlan, apiKey })),
      ),
    ),
  ),
];
const STORES: CredentialFacts[][] = [
  [],
  ...HELD.filter((c): c is CredentialFacts => c !== undefined).map((c) => [c]),
  [
    { signIn: false, onPlan: false, declinedPlan: true, apiKey: true },
    { signIn: true, onPlan: false, declinedPlan: false, apiKey: false },
  ],
  [
    { signIn: false, onPlan: false, declinedPlan: true, apiKey: true },
    { signIn: false, onPlan: false, declinedPlan: true, apiKey: true },
  ],
  [
    { signIn: true, onPlan: false, declinedPlan: false, apiKey: false },
    { signIn: false, onPlan: false, declinedPlan: false, apiKey: true },
  ],
];

beforeAll(async () => {
  ui = (await import(uiModule)) as UiModule;
});

describe("account kind, runtime and UI", () => {
  it("use the same words and meanings", () => {
    expect(ui.ACCOUNT_KINDS).toEqual(ACCOUNT_KINDS);
    expect(ui.ACCOUNT_KIND_LABELS).toEqual(ACCOUNT_KIND_LABELS);
    expect(ui.ACCOUNT_KIND_MEANINGS).toEqual(ACCOUNT_KIND_MEANINGS);
    for (const kind of ACCOUNT_KINDS) {
      expect(ui.accountKindTitle(kind)).toBe(accountKindTitle(kind));
    }
  });

  it("imply the same billing for every account block", () => {
    for (const account of ACCOUNTS) {
      expect(ui.impliedBilling(account), JSON.stringify(account)).toEqual(impliedBilling(account));
    }
  });

  it("give one account the same kind for every file and credential", () => {
    for (const facts of FACTS) {
      for (const credential of HELD) {
        expect(ui.accountKindOf(facts, credential), JSON.stringify([facts, credential])).toBe(
          accountKindOf(facts, credential),
        );
      }
    }
  });

  it("give a provider the same kind for every file and every set of stored accounts", () => {
    for (const facts of FACTS) {
      for (const store of STORES) {
        expect(ui.providerAccountKind(facts, store), JSON.stringify([facts, store])).toBe(
          providerAccountKind(facts, store),
        );
      }
    }
  });
});
