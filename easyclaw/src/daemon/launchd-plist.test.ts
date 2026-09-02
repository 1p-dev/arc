import { describe, expect, it } from "vitest";
import { buildLaunchAgentPlist } from "./launchd-plist.js";

describe("buildLaunchAgentPlist", () => {
  it("never persists raw vault key material", () => {
    const plist = buildLaunchAgentPlist({
      label: "ai.easy.gateway",
      programArguments: ["openclaw", "gateway"],
      stdoutPath: "/tmp/easy.out",
      stderrPath: "/tmp/easy.err",
      environment: {
        OPENCLAW_VAULT_KEY: "raw-key-material",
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
