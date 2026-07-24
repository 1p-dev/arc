import { describe, expect, it } from "vitest";
import { authProfileDisplayName, withAuthProfileDisplayName } from "./accounts.js";
import type { AuthProfileCredential } from "./types.js";

describe("provider account display names", () => {
  const credential: /* secret-scan-ok -- metadata-only test fixture */ AuthProfileCredential = {
    type: "oauth",
    provider: "openai-codex",
    expires: 1,
    metadata: { plan: "pro" },
  };

  it("sets a display name without dropping provider metadata", () => {
    const updated = withAuthProfileDisplayName(credential, "D2");

    expect(authProfileDisplayName(updated)).toBe("D2");
    expect(updated.metadata).toEqual({ plan: "pro", displayName: "D2" });
    expect(credential.metadata).toEqual({ plan: "pro" });
  });

  it("clears only the display name", () => {
    const named = withAuthProfileDisplayName(credential, "D2");
    const cleared = withAuthProfileDisplayName(named, undefined);

    expect(authProfileDisplayName(cleared)).toBeUndefined();
    expect(cleared.metadata).toEqual({ plan: "pro" });
  });

  it("ignores blank or malformed stored values", () => {
    expect(
      authProfileDisplayName({ ...credential, metadata: { displayName: "  " } }),
    ).toBeUndefined();
  });
});
