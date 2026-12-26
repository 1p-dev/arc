import { describe, expect, it } from "vitest";
import { agentNamedAccountRefusal } from "./agent-named-account.js";
import type { AuthProfileStore } from "./types.js";

const signIn = {
  type: "oauth",
  provider: "anthropic",
  access: "a",
  refresh: "r",
  expires: 4_102_444_800_000,
};
const store = (on: boolean) =>
  ({
    version: 1,
    profiles: { "anthropic:kept": signIn, ...(on ? { "anthropic:on": signIn } : {}) },
    accountPlace: {
      "anthropic:kept": "not_routable",
      ...(on ? { "anthropic:on": "routable" } : {}),
    },
  }) as unknown as AuthProfileStore;

describe("an account used only when picked, named by an agent", () => {
  it("is refused while another account of its provider is on for chat", () => {
    expect(agentNamedAccountRefusal("anthropic:kept", () => store(true))).toContain("only when a person picks it");
    expect(agentNamedAccountRefusal("anthropic:on", () => store(true))).toBeUndefined();
    expect(agentNamedAccountRefusal(undefined, () => store(true))).toBeUndefined();
  });

  it("is not refused when it is the provider's only way in, as for a model named alone", () => {
    expect(agentNamedAccountRefusal("anthropic:kept", () => store(false))).toBeUndefined();
  });

  it("is refused while the accounts cannot be read", () => {
    const unreadable = () => {
      throw new Error("unreadable");
    };
    expect(agentNamedAccountRefusal("anthropic:kept", unreadable)).toContain("cannot be checked now");
  });
});
