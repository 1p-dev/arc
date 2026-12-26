/**
 * A turn's account order leaves out an account its switches keep from that kind of turn (Use in Arc step 7, T-1206),
 * a named one included, and keeps it for any other turn.
 */
import { describe, expect, it } from "vitest";
import { resolveAuthProfileOrder } from "./order.js";
import type { AuthProfileStore } from "./types.js";

const OFF = { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" };

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:off": {
        type: "api_key",
        provider: "anthropic",
        key: "fixture-off-key", // secret-scan-ok: inert fixture
      },
      "anthropic:on": {
        type: "api_key",
        provider: "anthropic",
        key: "fixture-on-key", // secret-scan-ok: inert fixture
      },
    },
    order: { anthropic: ["anthropic:off", "anthropic:on"] },
    unattendedUse: { "anthropic:off": OFF },
  };
}

describe("resolveAuthProfileOrder with a turn's context", () => {
  it("drops the account switched off for unattended work from an unattended turn's order", () => {
    expect(
      resolveAuthProfileOrder({ store: store(), provider: "anthropic", turnContext: { unattended: true } }),
    ).toEqual(["anthropic:on"]);
  });

  it("drops it even when the turn names it on purpose", () => {
    const order = resolveAuthProfileOrder({
      store: store(),
      provider: "anthropic",
      routableFor: "chat",
      named: ["anthropic:off"],
      turnContext: { unattended: true },
    });
    expect(order).not.toContain("anthropic:off");
  });

  describe("while no account of the provider is on for Chat", () => {
    const ORDERS = [
      ["anthropic:off", "anthropic:on"],
      ["anthropic:on", "anthropic:off"],
    ];
    const orderOf = (listed: string[], params: { named?: string[]; unattended: boolean }) =>
      resolveAuthProfileOrder({
        store: {
          ...store(),
          order: { anthropic: listed },
          accountPlace: { "anthropic:off": "not_routable", "anthropic:on": "not_routable" },
        },
        provider: "anthropic",
        routableFor: "chat",
        ...(params.named ? { named: params.named } : {}),
        turnContext: { unattended: params.unattended },
      });

    it.each(ORDERS)("puts no other account in the place of a named one it drops (%s, %s)", (...listed) => {
      expect(orderOf(listed, { named: ["anthropic:off"], unattended: true })).toEqual([]);
      expect(orderOf(listed, { named: ["anthropic:off"], unattended: false })).toEqual(["anthropic:off"]);
    });

    it.each(ORDERS)("keeps the other account when none was named (%s, %s)", (...listed) => {
      expect(orderOf(listed, { unattended: true })).toEqual(["anthropic:on"]);
    });
  });

  describe("with an account that is off in Arc", () => {
    const orderOf = (other: "routable" | "not_routable", params: { named?: string[]; apiKeyOnly?: boolean }) =>
      resolveAuthProfileOrder({
        store: {
          ...store(),
          unattendedUse: {},
          arcUse: { "anthropic:off": OFF },
          accountPlace: { "anthropic:off": "not_routable", "anthropic:on": other },
        },
        provider: "anthropic",
        routableFor: "chat",
        ...params,
      });

    it("puts no account that is only when picked in the place of the named one", () => {
      expect(orderOf("not_routable", { named: ["anthropic:off"] })).toEqual([]);
      expect(orderOf("not_routable", { named: ["anthropic:off"], apiKeyOnly: true })).toEqual([]);
    });

    it("keeps an account that is on for Chat, and the other account when none was named", () => {
      expect(orderOf("routable", { named: ["anthropic:off"] })).toEqual(["anthropic:on"]);
      expect(orderOf("not_routable", {})).toEqual(["anthropic:on"]);
    });
  });

  it("keeps it for a turn with no unattended mark", () => {
    expect(resolveAuthProfileOrder({ store: store(), provider: "anthropic", turnContext: {} })).toEqual([
      "anthropic:off",
      "anthropic:on",
    ]);
  });
});
