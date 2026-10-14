import { describe, expect, it } from "vitest";
import { requirePlayerOneEnvAlias } from "../canon/env-names.js";
import { buildSystemdUnit } from "./systemd-unit.js";

describe("buildSystemdUnit", () => {
  it("quotes arguments with whitespace", () => {
    const unit = buildSystemdUnit({
      description: "Player One Gateway",
      programArguments: ["/usr/bin/player-one", "gateway", "--name", "My Bot"],
      environment: {},
    });
    const execStart = unit.split("\n").find((line) => line.startsWith("ExecStart="));
    expect(execStart).toBe('ExecStart=/usr/bin/player-one gateway --name "My Bot"');
  });

  it("renders control-group kill mode for child-process cleanup", () => {
    const unit = buildSystemdUnit({
      description: "Player One Gateway",
      programArguments: ["/usr/bin/player-one", "gateway", "run"],
      environment: {},
    });
    expect(unit).toContain("KillMode=control-group");
    expect(unit).toContain("TimeoutStopSec=30");
    expect(unit).toContain("TimeoutStartSec=30");
    expect(unit).toContain("SuccessExitStatus=0 143");
  });

  it("rejects environment values with line breaks", () => {
    expect(() =>
      buildSystemdUnit({
        description: "Player One Gateway",
        programArguments: ["/usr/bin/player-one", "gateway", "start"],
        environment: {
          INJECT: "ok\nExecStartPre=/bin/touch /tmp/oc15789_rce",
        },
      }),
    ).toThrow(/CR or LF/);
  });

  it("never persists raw vault key material in a unit", () => {
    const unit = buildSystemdUnit({
      description: "Player One Gateway",
      programArguments: ["/usr/bin/player-one", "gateway"],
      environment: {
        // The legacy spelling, composed from the canon: written out as a
        // literal it degenerates into a duplicate of the case below under a
        // mechanical flip, and the legacy coverage vanishes while both cases
        // still pass (r2-envs, 2026-09-03).
        [requirePlayerOneEnvAlias("PLAYER_ONE_VAULT_KEY").legacy]: "raw-key-material",
        PLAYER_ONE_VAULT_KEY_FILE: "/run/credentials/player-one-vault",
      },
    });
    expect(unit).not.toContain("raw-key-material");
    expect(unit).toContain("PLAYER_ONE_VAULT_KEY_FILE=/run/credentials/player-one-vault");
  });

  it("never persists raw vault key material under the PLAYER_ONE spelling either", () => {
    // The canon pair means the boot-time alias mapping copies a KEK supplied
    // under one spelling into the other, so the unit writer sees both.
    const unit = buildSystemdUnit({
      description: "Player One Gateway",
      programArguments: ["/usr/bin/player-one", "gateway"],
      environment: {
        PLAYER_ONE_VAULT_KEY: "raw-key-material",
        PLAYER_ONE_VAULT_KEY_FILE: "/run/credentials/player-one-vault",
      },
    });
    expect(unit).not.toContain("raw-key-material");
    expect(unit).toContain("PLAYER_ONE_VAULT_KEY_FILE=/run/credentials/player-one-vault");
  });
});
