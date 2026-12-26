import { describe, expect, it } from "vitest";
import type { UiInstancesStore } from "./store.js";
import type { CardRecord, UiResponse } from "./types.js";
import { describeUndeliveredPress } from "./undelivered-press.js";

const UI_ID = "ui_abcdefghijklmnopqrst";

const card = {
  uiId: UI_ID,
  title: "Connect the shop",
  spec: {
    components: [
      { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, children: ["account", "key"] },
      { id: "account", component: "TextField", label: "Account id", value: { path: "/answers/account" } },
      { id: "key", component: "VaultField", label: "Secret key", value: { path: "/__vault/shop_key" } },
    ],
  },
  data: { answers: { account: "" } },
  finalActions: ["submit"],
  wait: true,
  round: 1,
  revision: 2,
  state: "open",
} as unknown as CardRecord;

const storeOf = (record: CardRecord | null, pressKey: string | null = "press-1") =>
  ({ get: () => record, lockInfo: () => ({ pressKey }) }) as unknown as UiInstancesStore;

function response(values: Record<string, unknown>): UiResponse {
  return { uiId: UI_ID, round: 1, revision: 1, action: "submit", values, idempotencyKey: "press-1" };
}

describe("what the person is told of an answer that did not arrive", () => {
  it("gives back what they typed under the field's own name, whole", () => {
    const { text, answer } = describeUndeliveredPress(storeOf(card), response({ "answers/account": "acct 1\nacct 2" }));
    expect(text).toContain("“Connect the shop”: the card was changed while your answer was waiting.");
    expect(answer).toContain("Account id: acct 1\nacct 2");
  });

  it("names the button by its own words, and never by the action's name", () => {
    expect(describeUndeliveredPress(storeOf(card), response({ "answers/account": "acct" })).answer).toBe(
      "Account id: acct",
    );
    const yes = { id: "root", component: "Button", label: "Yes, connect it", action: { event: { name: "submit" } } };
    const asked = { ...card, spec: { components: [yes] }, data: {} } as unknown as CardRecord;
    expect(describeUndeliveredPress(storeOf(asked), response({})).answer).toBe("You pressed: Yes, connect it");
  });

  it.each([
    ["sent with a ticket", "vt_abcdefghijklmnopqrst"],
    ["left empty", ""],
  ])("never names a secret field, %s", (_name, value) => {
    const told = describeUndeliveredPress(
      storeOf(card),
      response({ "answers/account": "acct", "__vault/shop_key": value }),
    );
    for (const part of ["__vault", "shop_key", "Secret key", "vt_"]) {
      expect(JSON.stringify(told)).not.toContain(part);
    }
  });

  it("says a card that was closed is closed, though closing it also changed its revision", () => {
    const closed = { ...card, state: "closed" } as CardRecord;
    expect(describeUndeliveredPress(storeOf(closed), response({})).text).toContain("the card was closed while");
  });
});
