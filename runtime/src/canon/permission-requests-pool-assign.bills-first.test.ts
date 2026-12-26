import { expect, it } from "vitest";
import {
  describePermissionChangeAsked,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
} from "./permission-requests.js";

const ORDER = "change the order of Work Pool's accounts to Work, API key, Home";
const BILLS = ". This puts API key, which can add to your bill, ahead of accounts that can't";

function asked(extra: Record<string, unknown> = {}) {
  const normalized = normalizePermissionRequestChange({
    kind: "pool-assign",
    poolId: "work",
    poolName: "Work Pool",
    payerSummary: "Work Pool",
    targetKind: "pool-update",
    targetId: "work",
    coversChildren: true,
    expectedRevision: "a".repeat(64),
    accountOrder: ["anthropic:work", "anthropic:key", "anthropic:home"],
    previousAccountOrder: ["anthropic:work", "anthropic:home", "anthropic:key"],
    billsFirst: ["anthropic:key"],
    accountNames: { "anthropic:work": "Work", "anthropic:key": "API key", "anthropic:home": "Home" },
    ...extra,
  });
  if (!normalized.ok) {
    throw new Error(normalized.reason);
  }
  return normalized.change;
}

it("a pool order's card names the accounts, and says which one that can add to the bill moves ahead", () => {
  expect(describePermissionChangeAsked(asked())).toBe(`${ORDER}${BILLS}`);
});

it.each(["approved", "denied", "expired"] as const)("the line after %s says the order and not the bill", (status) => {
  const line = describePermissionRequestOutcome({ requester: "Nova", target: "Nova", self: true }, asked(), status);
  expect(line).toContain(ORDER);
  expect(line).not.toContain("your bill");
});

it("a pool's card names its accounts whatever else changes in it", () => {
  const words = describePermissionChangeAsked(
    asked({
      nextPoolName: "Studio Pool",
      accountOrder: ["anthropic:key", "anthropic:work", "anthropic:new"],
      accountNames: {
        "anthropic:work": "Work",
        "anthropic:key": "API key",
        "anthropic:home": "Home",
        "anthropic:new": "Spare",
      },
      accountOtherPools: { "anthropic:new": ["Home Pool"] },
    }),
  );
  expect(words).toContain("add Spare (also in Home Pool); remove Home (accounts stay connected in their other pools)");
  expect(words).toContain("set account order to API key, Work and Spare");
  expect(words).not.toContain("anthropic:");
  expect(words.endsWith(BILLS)).toBe(true);
});

it("two accounts of one name are told apart by their ids", () => {
  const names = { "anthropic:work": "Claude (API key)", "anthropic:key": "Claude (API key)", "anthropic:home": "Home" };
  expect(describePermissionChangeAsked(asked({ accountNames: names }))).toContain(
    "to Claude (API key) (anthropic:work), Claude (API key) (anthropic:key), Home",
  );
});

const ADD = {
  accountOrder: ["anthropic:work", "anthropic:home", "anthropic:key"],
  previousAccountOrder: ["anthropic:work", "anthropic:home"],
  billsFirst: undefined,
  billsAdded: ["anthropic:key"],
};
const TAKE_OUT = {
  accountOrder: ["anthropic:home", "anthropic:key"],
  previousAccountOrder: ["anthropic:work", "anthropic:home", "anthropic:key"],
  billsFirst: undefined,
  billsStay: ["anthropic:key"],
};

it("a pool's card says when an account it adds can add to the bill", () => {
  expect(describePermissionChangeAsked(asked(ADD))).toBe(
    "add API key to Work Pool's accounts. The order is then Work, Home, API key. API key can add to your bill",
  );
  expect(
    describePermissionChangeAsked(asked({ ...ADD, accountOtherPools: { "anthropic:key": ["Home Pool"] } })),
  ).toContain("add API key (also in Home Pool) to Work Pool's accounts. ");
});

it("a pool's card says when one that can add to the bill stays and a plan account is taken out", () => {
  expect(describePermissionChangeAsked(asked(TAKE_OUT))).toBe(
    "take Work out of Work Pool's accounts. The order is then Home, API key. API key, which can add to your bill, stays in the pool. Work stays connected in its other pools",
  );
});

it("a change of several things says each after the list of edits", () => {
  const added = describePermissionChangeAsked(asked({ ...ADD, nextPoolName: "Studio" }));
  expect(added.startsWith("update account pool Work Pool (paid by Work Pool): rename to Studio; add API key;")).toBe(
    true,
  );
  expect(added.endsWith(". This adds API key, which can add to your bill")).toBe(true);
  expect(describePermissionChangeAsked(asked({ ...TAKE_OUT, nextPoolName: "Studio" }))).toContain(
    ". API key, which can add to your bill, stays in the pool",
  );
});

it.each([
  [ADD, "add API key to Work Pool's accounts"],
  [TAKE_OUT, "take Work out of Work Pool's accounts"],
])("the line after a No says only what was asked for", (extra, action) => {
  expect(
    describePermissionRequestOutcome({ requester: "Nova", target: "Nova", self: true }, asked(extra), "denied"),
  ).toBe(`The operator declined the request to ${action}. Nothing changed.`);
});
