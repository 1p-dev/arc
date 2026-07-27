import path from "node:path";
import { describe, expect, it } from "vitest";
import { allowsLegacyCredentialGroupRead } from "./legacy-credential-path-policy.js";

describe("legacy credential path policy", () => {
  const stateDir = path.resolve("/state/.openclaw");
  const credentialPath = path.join(stateDir, "credentials", "user-prompt", "brave");

  it("allows legacy-compatible credential files to carry agent-readable ACLs", () => {
    expect(
      allowsLegacyCredentialGroupRead({
        targetPath: credentialPath,
        stateDir,
        profile: "legacy-compatible",
      }),
    ).toBe(true);
  });

  it("keeps vault-native installations owner-only", () => {
    expect(
      allowsLegacyCredentialGroupRead({
        targetPath: credentialPath,
        stateDir,
        profile: "vault-native",
      }),
    ).toBe(false);
  });

  it("does not trust sibling paths with a matching prefix", () => {
    expect(
      allowsLegacyCredentialGroupRead({
        targetPath: path.join(stateDir, "credentials-copy", "brave"),
        stateDir,
        profile: "legacy-compatible",
      }),
    ).toBe(false);
  });
});
