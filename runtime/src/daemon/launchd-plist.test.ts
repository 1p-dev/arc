import { describe, expect, it } from "vitest";
import { buildLaunchAgentPlist } from "./launchd-plist.js";

describe("buildLaunchAgentPlist", () => {
  it("never persists raw vault key material", () => {
    const plist = buildLaunchAgentPlist({
      label: "ai.player-one.gateway",
      programArguments: ["1p", "gateway"],
      stdoutPath: "/tmp/player-one.out",
      stderrPath: "/tmp/player-one.err",
      environment: {
        PLAYER_ONE_VAULT_KEY: "raw-key-material",
        PLAYER_ONE_VAULT_KEY_FILE: "/run/credentials/player-one-vault",
      },
    });
    expect(plist).not.toContain("raw-key-material");
    expect(plist).toContain("PLAYER_ONE_VAULT_KEY_FILE");
    expect(plist).toContain("/run/credentials/player-one-vault");
  });
});
