import { describe, expect, it } from "vitest";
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

  it("renders mixed kill mode so hosted apps outlive shutdown drain before cgroup cleanup", () => {
    const unit = buildSystemdUnit({
      description: "Player One Gateway",
      programArguments: ["/usr/bin/player-one", "gateway", "run"],
      environment: {},
    });
    expect(unit).toContain("KillMode=mixed");
    expect(unit).not.toContain("KillMode=control-group");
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
        PLAYER_ONE_VAULT_KEY: "raw-key-material",
        PLAYER_ONE_VAULT_KEY_FILE: "/run/credentials/player-one-vault",
      },
    });
    expect(unit).not.toContain("raw-key-material");
    expect(unit).toContain("PLAYER_ONE_VAULT_KEY_FILE=/run/credentials/player-one-vault");
  });
});
