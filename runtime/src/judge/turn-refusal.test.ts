import { describe, expect, it } from "vitest";
import { judgementTurnRefusal } from "./turn-refusal.js";

const MESSAGE = "This isn't used for other people's chats.";

const deps = {
  chain: () => ["typesafe/jev-1.13.0"],
  isConnected: () => true,
  isSwitchedOff: () => false,
  account: () => ({ usable: false, reason: "accounts-refused-for-turn", message: MESSAGE }) as const,
};

describe("judgementTurnRefusal", () => {
  it("gives the refusal of a connected provider whose account is refused for the turn", () => {
    expect(judgementTurnRefusal({}, deps)).toBe(MESSAGE);
  });

  it("says nothing when no provider is connected, or the account is out for another reason", () => {
    expect(judgementTurnRefusal({}, { ...deps, isConnected: () => false })).toBeUndefined();
    expect(judgementTurnRefusal({}, { ...deps, isSwitchedOff: () => true })).toBeUndefined();
    expect(
      judgementTurnRefusal({}, { ...deps, account: () => ({ usable: false, reason: "accounts-off" }) as const }),
    ).toBeUndefined();
  });
});
