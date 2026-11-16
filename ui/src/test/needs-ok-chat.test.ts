import { describe, expect, it } from "vitest";
import { chatModelLevel, chatModelNeedsOk, usedAutomatically, type ChatModelRow } from "@/lib/chatModelSwitches";
import { fixtureModel } from "@/test/helpers/models";

// Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes, for that use. The
// runtime marks a chat model allowed on a key never allowed for chat (`notRoutable.needsOk`); Agent Models reads it.
describe("a chat model held for the operator's OK", () => {
  const key = (model: ChatModelRow) => `${model.provider}/${model.id}`;
  const held = {
    ...fixtureModel("api-mini"),
    billing: "pay_per_use",
    decidedBy: "account",
    notRoutable: { level: "account", reason: "placed_not_routable", needsOk: true, needsOkAccount: "fixture:key" },
  } as ChatModelRow;
  const allowed = { allowed: new Set([key(held)]), blocked: new Set<string>() };

  it("is not used automatically while the runtime marks it, though its switch says allowed", () => {
    expect(chatModelNeedsOk(held, { switches: allowed })).toBe(true);
    const level = chatModelLevel(held, { keptOut: true, switches: allowed });
    expect(level).toBe("account");
    expect(usedAutomatically(level)).toBe(false);
    // Even where the page still reads its account as used for chat, the runtime's mark wins.
    expect(usedAutomatically(chatModelLevel(held, { keptOut: false, switches: allowed }))).toBe(false);
  });

  it("is used automatically once the runtime's answer no longer marks it, as after Allow", () => {
    const { notRoutable: _gone, ...placed } = held;
    expect(chatModelNeedsOk(placed as ChatModelRow, { switches: allowed })).toBe(false);
    expect(chatModelLevel({ ...placed, decidedBy: "allowed" } as ChatModelRow, { keptOut: true, switches: allowed })).toBe("allowed");
  });

  it("is not held when the switch is not allowed: a plain kept-out account stays its own level", () => {
    const none = { allowed: new Set<string>(), blocked: new Set<string>() };
    expect(chatModelNeedsOk(held, { switches: none })).toBe(false);
    expect(chatModelLevel(held, { keptOut: true, switches: none })).toBe("account");
  });
});
