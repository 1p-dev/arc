import { describe, expect, it } from "vitest";
import { resolveStoredSessionPinProfileId } from "./payer-affinity.js";
import type { AuthProfileStore } from "./types.js";

const ID = "anthropic:via:cliproxy:a5";

function storeWith(credential: Record<string, unknown>): AuthProfileStore {
  return { version: 1, profiles: { [ID]: credential } } as unknown as AuthProfileStore;
}

describe("a user pin on a :via: id is decided by its credential (T-1206)", () => {
  it("treats a direct sign-in stored under a :via: id as an ordinary pin, not a payer-affinity pin", () => {
    const store = storeWith({ type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: 1 });
    expect(
      resolveStoredSessionPinProfileId({ authProfileOverride: ID, authProfileOverrideSource: "user", store }),
    ).toBeUndefined();
  });

  it("keeps a real router account's user pin as a payer-affinity pin", () => {
    const store = storeWith({
      type: "api_key",
      provider: "anthropic",
      keyRef: { source: "vault", provider: "player-one", id: "k" },
      accountKind: "subscription",
      servedModels: ["claude-opus-5-5"],
      servedKinds: ["chat"],
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a5",
        ref: "r",
        label: "CLIProxyAPI",
      },
    });
    expect(
      resolveStoredSessionPinProfileId({ authProfileOverride: ID, authProfileOverrideSource: "user", store }),
    ).toBe(ID);
  });

  it("falls back to the id shape only with no store to read", () => {
    expect(resolveStoredSessionPinProfileId({ authProfileOverride: ID, authProfileOverrideSource: "user" })).toBe(ID);
  });
});
