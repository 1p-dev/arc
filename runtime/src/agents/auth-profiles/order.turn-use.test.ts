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

  it("keeps it for a turn with no unattended mark", () => {
    expect(resolveAuthProfileOrder({ store: store(), provider: "anthropic", turnContext: {} })).toEqual([
      "anthropic:off",
      "anthropic:on",
    ]);
  });
});
