import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveBoundDeliveryDestination } from "./delivery-binding.js";
import { resolveSessionDeliveryTarget } from "./targets.js";

const SESSION_KEY = "agent:main:main";

function cfgWith(bindings: unknown[]): OpenClawConfig {
  return { bindings } as unknown as OpenClawConfig;
}

function deliveryBinding(overrides: Record<string, unknown> = {}) {
  return {
    type: "delivery",
    sessionKey: SESSION_KEY,
    destination: { channel: "telegram", to: "555000123" },
    ...overrides,
  };
}

describe("resolveBoundDeliveryDestination", () => {
  it("resolves the destination pinned to the session", () => {
    const bound = resolveBoundDeliveryDestination({
      cfg: cfgWith([deliveryBinding()]),
      sessionKey: SESSION_KEY,
    });

    expect(bound).toEqual({ channel: "telegram", to: "555000123" });
  });

  it("matches the session key regardless of casing", () => {
    const bound = resolveBoundDeliveryDestination({
      cfg: cfgWith([deliveryBinding({ sessionKey: "Agent:Main:MAIN" })]),
      sessionKey: SESSION_KEY,
    });

    expect(bound?.to).toBe("555000123");
  });

  it("ignores a binding for a different session", () => {
    const bound = resolveBoundDeliveryDestination({
      cfg: cfgWith([deliveryBinding({ sessionKey: "agent:main:telegram:main:direct:999" })]),
      sessionKey: SESSION_KEY,
    });

    expect(bound).toBeUndefined();
  });

  /**
   * Two bindings for one session have no safe winner, and choosing one would be
   * exactly the inference a delivery binding exists to replace.
   */
  it("refuses to guess when two bindings claim one session", () => {
    const bound = resolveBoundDeliveryDestination({
      cfg: cfgWith([
        deliveryBinding(),
        deliveryBinding({ destination: { channel: "telegram", to: "111" } }),
      ]),
      sessionKey: SESSION_KEY,
    });

    expect(bound).toBeUndefined();
  });

  it("rejects a destination that cannot be delivered to", () => {
    for (const destination of [
      { channel: "not-a-channel", to: "555000123" },
      { channel: "telegram", to: "   " },
    ]) {
      expect(
        resolveBoundDeliveryDestination({
          cfg: cfgWith([deliveryBinding({ destination })]),
          sessionKey: SESSION_KEY,
        }),
      ).toBeUndefined();
    }
  });

  it("ignores route bindings entirely", () => {
    const bound = resolveBoundDeliveryDestination({
      cfg: cfgWith([
        { type: "route", agentId: "main", match: { channel: "telegram", accountId: "main" } },
      ]),
      sessionKey: SESSION_KEY,
    });

    expect(bound).toBeUndefined();
  });
});

describe("resolveSessionDeliveryTarget with a bound destination", () => {
  const boundDestination = { channel: "telegram", to: "555000123" } as const;

  /**
   * The case this feature exists for: #437 retired the mutable last-recipient
   * fields on the operator's own main chat, leaving it with nowhere to send.
   */
  it("gives a session with no delivery history somewhere to send", () => {
    const target = resolveSessionDeliveryTarget({ entry: undefined, boundDestination });

    expect(target.channel).toBe("telegram");
    expect(target.to).toBe("555000123");
  });

  it("outranks the session's mutable last-recipient fields", () => {
    const entry = {
      lastChannel: "slack",
      lastTo: "U-someone-else",
    } as unknown as SessionEntry;

    const target = resolveSessionDeliveryTarget({ entry, boundDestination });

    expect(target.channel).toBe("telegram");
    expect(target.to).toBe("555000123");
  });

  /**
   * A real inbound turn must still reply to itself. If the binding won here, a
   * message from one person could be answered to another.
   */
  it("never overrides the channel a turn actually arrived on", () => {
    const target = resolveSessionDeliveryTarget({
      entry: undefined,
      boundDestination,
      turnSourceChannel: "slack",
      turnSourceTo: "U-real-sender",
    });

    expect(target.channel).toBe("slack");
    expect(target.to).toBe("U-real-sender");
  });

  /**
   * Taking the channel from a binding and the recipient from stale session state
   * would address the wrong person on the pinned channel.
   */
  it("takes the binding whole rather than merging it with stale state", () => {
    const entry = {
      lastChannel: "telegram",
      lastTo: "111-stale-recipient",
      lastAccountId: "stale-account",
    } as unknown as SessionEntry;

    const target = resolveSessionDeliveryTarget({
      entry,
      boundDestination: { channel: "telegram", to: "555000123", accountId: "main" },
    });

    expect(target.to).toBe("555000123");
    expect(target.accountId).toBe("main");
  });

  it("leaves behaviour unchanged when there is no binding", () => {
    const entry = { lastChannel: "telegram", lastTo: "222" } as unknown as SessionEntry;

    const target = resolveSessionDeliveryTarget({ entry });

    expect(target.channel).toBe("telegram");
    expect(target.to).toBe("222");
  });
});
