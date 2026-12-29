/** @vitest-environment jsdom */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderAccountsMap } from "@/gateway/providerAccounts";

const accounts = vi.hoisted(() => ({ data: null as unknown }));
vi.mock("@/gateway/jobsApi", () => ({ useProviderAccounts: () => ({ data: accounts.data, loading: false, refetch: vi.fn() }) }));

import { BillingConfirmDialog } from "@/components/routing-list/BillingConfirmDialog";
import { coveredAccountNames } from "@/lib/coveredAccounts";
import { accountPageName } from "@/lib/accountPageName";

type Stored = { id: string; customName?: string; email?: string };

function stored(rows: Stored[]): ProviderAccountsMap {
  const provider = (id: string) => id.split(":")[0];
  return {
    byProvider: {},
    providerIds: [],
    profiles: Object.fromEntries(rows.map(({ id, customName }) => [id, { id, provider: provider(id), customName }])),
    byProfile: Object.fromEntries(
      rows.map(({ id, customName, email }) => [
        id,
        { provider: provider(id), profileId: id, customName, email, profileSource: "api_key" as const, fetchedAt: 0 },
      ]),
    ),
  };
}
const cover = (rows: Stored[]) => rows.map(({ id }) => ({ id, label: `runtime ${id}` }));
const names = (rows: Stored[]) => coveredAccountNames(cover(rows), stored(rows));

beforeEach(() => {
  accounts.data = null;
});
afterEach(cleanup);

describe("the accounts a yes covers", () => {
  it("are named as the Accounts page names them, the email of an unnamed one included", () => {
    const rows = [
      { id: "my-router:one", customName: "Studio router", email: "studio@example.com" },
      { id: "my-router:two", email: "sam@example.com" },
      { id: "my-router:three" },
    ];
    expect(names(rows)).toEqual(["Studio router", "sam@example.com", "my-router"]);
    expect(names(rows)).toEqual(
      rows.map(({ customName, email }) => accountPageName({ provider: "my-router", customName, account: { email } })),
    );
  });

  it.each([
    ["with no name", [{ id: "my-router:one" }, { id: "my-router:two" }], "my-router · one"],
    [
      "of the same name",
      [{ id: "my-router:one", customName: "Studio" }, { id: "my-router:two", customName: "Studio" }],
      "Studio (my-router) · one",
    ],
    [
      "of the same name and end",
      [{ id: "volcengine:default", customName: "Studio" }, { id: "volcengine:DEFAULT", customName: "Studio" }],
      "Studio (Volcengine) · volcengine:default",
    ],
  ])("are told from an account %s that the yes doesn't cover", (_label, rows, name) => {
    expect(coveredAccountNames(cover(rows.slice(0, 1)), stored(rows))).toEqual([name]);
  });

  it("get the end of their id only where another still reads the same", () => {
    expect(
      names([
        { id: "my-router:one", customName: "Studio" },
        { id: "my-router:two", customName: "Studio" },
        { id: "my-router:three", customName: "Travel" },
      ]),
    ).toEqual(["Studio (my-router) · one", "Studio (my-router) · two", "Travel"]);
    expect(names([{ id: "my-router:one" }, { id: "my-router:two" }])).toEqual(["my-router · one", "my-router · two"]);
  });

  it("have the runtime's name and their whole id where the accounts can't be read", () => {
    const covered = cover([{ id: "my-router:one" }, { id: "my-router:two" }]);
    const named = ["runtime my-router:one · my-router:one", "runtime my-router:two · my-router:two"];
    expect(coveredAccountNames(covered, null)).toEqual(named);
    expect(coveredAccountNames(covered, stored([]))).toEqual(named);
  });

  const STUDIO = { id: "my-router:one", customName: "Studio router" };
  const SAM = { id: "my-router:two", email: "sam@example.com" };
  const OTHER = { id: "other-router:one", customName: "Other router" };
  const KEY = { id: "volcengine:one", customName: "Work" };
  const PLAN_KEY = { id: "volcengine-plan:two", customName: "Plan" };
  it.each([
    ["all of several", [STUDIO, SAM], [STUDIO, SAM], "This covers 2 accounts: Studio router and sam@example.com."],
    ["the one covered where the provider has another", [STUDIO, SAM], [STUDIO], "This covers one account: Studio router."],
    ["the one covered where the accounts can't be read", null, [STUDIO], "This covers one account: runtime my-router:one · my-router:one."],
    ["not the provider's only account", [STUDIO, OTHER], [STUDIO], undefined],
    ["a key beside its vendor's coding plan", [KEY, PLAN_KEY], [KEY], "This covers one account: Work."],
  ])("the question names %s", (_label, all, covered, words) => {
    accounts.data = all ? stored(all) : null;
    const { baseElement } = render(
      <BillingConfirmDialog
        open
        onOpenChange={() => undefined}
        biller="My router"
        phrase="pay_per_use"
        uses={[{ label: "Fixture Large" }]}
        accounts={cover(covered)}
        onConfirm={() => undefined}
      />,
    );
    expect(baseElement.querySelector("[data-billing-accounts]")?.textContent).toBe(words);
  });
});

describe("the question's line above its buttons", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows only while there is more text below", () => {
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(300);
    const { baseElement } = render(
      <BillingConfirmDialog open onOpenChange={() => undefined} biller="My router" phrase="pay_per_use" uses={[]} onConfirm={() => undefined} />,
    );
    const text = baseElement.querySelector("[data-more-below]") as HTMLElement;
    expect(text).toBeTruthy();
    text.scrollTop = 100;
    fireEvent.scroll(text);
    expect(baseElement.querySelector("[data-more-below]")).toBeNull();
  });
});
