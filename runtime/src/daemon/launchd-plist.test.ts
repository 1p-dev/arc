import { describe, expect, it } from "vitest";
import { requireEasyEnvAlias } from "../canon/env-names.js";
import { buildLaunchAgentPlist } from "./launchd-plist.js";

describe("buildLaunchAgentPlist", () => {
  it("never persists raw vault key material", () => {
    const plist = buildLaunchAgentPlist({
      label: "ai.easy.gateway",
      programArguments: ["openclaw", "gateway"],
      stdoutPath: "/tmp/easy.out",
      stderrPath: "/tmp/easy.err",
      environment: {
        // The legacy spelling, composed from the canon: written out as a
        // literal it degenerates into a duplicate of the case below under a
        // mechanical flip, and the legacy coverage vanishes while both cases
        // still pass (r2-envs, 2026-09-03).
        [requireEasyEnvAlias("EASY_VAULT_KEY").legacy]: "raw-key-material",
        EASY_VAULT_KEY_FILE: "/run/credentials/easy-vault",
      },
    });
    expect(plist).not.toContain("raw-key-material");
    expect(plist).toContain("EASY_VAULT_KEY_FILE");
    expect(plist).toContain("/run/credentials/easy-vault");
  });

  it("never persists raw vault key material under the EASY spelling either", () => {
    const plist = buildLaunchAgentPlist({
      label: "ai.easy.gateway",
      programArguments: ["openclaw", "gateway"],
      stdoutPath: "/tmp/easy.out",
      stderrPath: "/tmp/easy.err",
      environment: {
        EASY_VAULT_KEY: "raw-key-material",
        EASY_VAULT_KEY_FILE: "/run/credentials/easy-vault",
      },
    });
    expect(plist).not.toContain("raw-key-material");
    expect(plist).toContain("/run/credentials/easy-vault");
  });
});
