import { describe, expect, it } from "vitest";
import { requirePlayerOneEnvAlias } from "../canon/env-names.js";
import { buildLaunchAgentPlist } from "./launchd-plist.js";

describe("buildLaunchAgentPlist", () => {
  it("never persists raw vault key material", () => {
    const plist = buildLaunchAgentPlist({
      label: "ai.player-one.gateway",
      programArguments: ["1p", "gateway"],
      stdoutPath: "/tmp/player-one.out",
      stderrPath: "/tmp/player-one.err",
      environment: {
        // The legacy spelling, composed from the canon: written out as a
        // literal it degenerates into a duplicate of the case below under a
        // mechanical flip, and the legacy coverage vanishes while both cases
        // still pass (r2-envs, 2026-09-03).
        [requirePlayerOneEnvAlias("PLAYER_ONE_VAULT_KEY").legacy]: "raw-key-material",
        PLAYER_ONE_VAULT_KEY_FILE: "/run/credentials/player-one-vault",
      },
    });
    expect(plist).not.toContain("raw-key-material");
    expect(plist).toContain("PLAYER_ONE_VAULT_KEY_FILE");
    expect(plist).toContain("/run/credentials/player-one-vault");
  });

  it("never persists raw vault key material under the PLAYER_ONE spelling either", () => {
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
    expect(plist).toContain("/run/credentials/player-one-vault");
  });
});
