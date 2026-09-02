import path from "node:path";
import { describe, expect, it } from "vitest";
import { allowsLegacyCredentialGroupRead } from "./legacy-credential-path-policy.js";

describe("legacy credential path policy", () => {
  const stateDir = path.resolve("/state/.openclaw");
  const homeDir = path.resolve("/home/node");
  const credentialPath = path.join(stateDir, "credentials", "user-prompt", "brave");
  const homeCredentialPath = path.join(homeDir, ".openclaw", "credentials", "user-prompt", "brave");

  it("allows legacy-compatible credential files to carry agent-readable ACLs", () => {
    expect(
      allowsLegacyCredentialGroupRead({
        targetPath: credentialPath,
        stateDir,
        profile: "legacy-compatible",
      }),
    ).toBe(true);
  });

  it("allows the canonical legacy home credential root when state is elsewhere", () => {
    expect(
      allowsLegacyCredentialGroupRead({
        targetPath: homeCredentialPath,
        stateDir,
        homeDir,
        profile: "legacy-compatible",
      }),
    ).toBe(true);
  });

  it("keeps vault-native installations owner-only", () => {
    expect(
      allowsLegacyCredentialGroupRead({
        targetPath: credentialPath,
        stateDir,
        homeDir,
        profile: "vault-native",
      }),
    ).toBe(false);
  });

  it("does not trust sibling paths with a matching prefix", () => {
    expect(
      allowsLegacyCredentialGroupRead({
        targetPath: path.join(stateDir, "credentials-copy", "brave"),
        stateDir,
        homeDir,
        profile: "legacy-compatible",
      }),
    ).toBe(false);
  });

  it("does not trust sibling paths beside the canonical home credential root", () => {
    expect(
      allowsLegacyCredentialGroupRead({
        targetPath: path.join(homeDir, ".openclaw", "credentials-copy", "brave"),
        stateDir,
        homeDir,
        profile: "legacy-compatible",
      }),
    ).toBe(false);
  });
});
