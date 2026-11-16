import { describe, expect, it } from "vitest";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import {
  accountDisplayName,
  authProfileDisplayName,
  carryForwardOperatorMetadata,
  withAuthProfileDisplayName,
} from "./account-name.js";

const cred = (metadata?: Record<string, string>): AuthProfileCredential => ({
  type: "api_key",
  provider: "anthropic",
  key: "k",
  ...(metadata ? { metadata } : {}),
});

// The write precedence is the fact (ruling 20; the #445 rule): a writer that
// states the key wins; only an absent one is filled in.
describe("the operator-name carry rule", () => {
  it("fills an absent name from the previous credential", () => {
    const next = carryForwardOperatorMetadata(cred({ displayName: "Work" }), cred());
    expect(authProfileDisplayName(next)).toBe("Work");
  });

  it("lets a writer that states the key win, including an explicit empty", () => {
    const stated = carryForwardOperatorMetadata(cred({ displayName: "Work" }), cred({ displayName: "Personal" }));
    expect(authProfileDisplayName(stated)).toBe("Personal");

    const cleared = carryForwardOperatorMetadata(cred({ displayName: "Work" }), cred({ displayName: "" }));
    // The stated empty wins the carry; the accessor then reads it as unset.
    expect(authProfileDisplayName(cleared)).toBeUndefined();
  });

  it("carries nothing from a nameless or absent previous credential", () => {
    expect(authProfileDisplayName(carryForwardOperatorMetadata(cred(), cred()))).toBeUndefined();
    expect(authProfileDisplayName(carryForwardOperatorMetadata(undefined, cred()))).toBeUndefined();
  });

  it("preserves provider metadata when setting and clearing the name", () => {
    const named = withAuthProfileDisplayName(cred({ vaultManaged: "x" }), "Work");
    expect(named.metadata).toEqual({ vaultManaged: "x", displayName: "Work" });
    const cleared = withAuthProfileDisplayName(named, undefined);
    expect(cleared.metadata).toEqual({ vaultManaged: "x" });
  });
});

describe("accountDisplayName", () => {
  it("is the connection's name first", () => {
    expect(accountDisplayName({ accountName: "Work", email: "ada@example.com", providerName: "xAI" })).toBe("Work");
  });

  it("is the email when there is no name", () => {
    expect(accountDisplayName({ email: "ada@example.com", providerName: "xAI" })).toBe("ada@example.com");
    expect(accountDisplayName({ accountName: "  ", email: "ada@example.com", providerName: "xAI" })).toBe(
      "ada@example.com",
    );
  });

  it("is the provider's name when there is neither, as an API key reads", () => {
    expect(accountDisplayName({ providerName: "OpenAI" })).toBe("OpenAI");
    expect(accountDisplayName({ accountName: null, email: " ", providerName: "ElevenLabs" })).toBe("ElevenLabs");
  });
});
