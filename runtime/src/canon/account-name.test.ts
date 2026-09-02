import { describe, expect, it } from "vitest";
import {
  authProfileDisplayName,
  carryForwardOperatorMetadata,
  withAuthProfileDisplayName,
} from "./account-name.js";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";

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
    const stated = carryForwardOperatorMetadata(
      cred({ displayName: "Work" }),
      cred({ displayName: "Personal" }),
    );
    expect(authProfileDisplayName(stated)).toBe("Personal");

    const cleared = carryForwardOperatorMetadata(
      cred({ displayName: "Work" }),
      cred({ displayName: "" }),
    );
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
