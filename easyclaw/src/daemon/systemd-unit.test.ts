import { describe, expect, it } from "vitest";
import { buildSystemdUnit } from "./systemd-unit.js";

describe("buildSystemdUnit", () => {
  it("quotes arguments with whitespace", () => {
    const unit = buildSystemdUnit({
      description: "OpenClaw Gateway",
      programArguments: ["/usr/bin/openclaw", "gateway", "--name", "My Bot"],
      environment: {},
    });
    const execStart = unit.split("\n").find((line) => line.startsWith("ExecStart="));
    expect(execStart).toBe('ExecStart=/usr/bin/openclaw gateway --name "My Bot"');
  });

  it("renders control-group kill mode for child-process cleanup", () => {
    const unit = buildSystemdUnit({
      description: "OpenClaw Gateway",
      programArguments: ["/usr/bin/openclaw", "gateway", "run"],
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
        description: "OpenClaw Gateway",
        programArguments: ["/usr/bin/openclaw", "gateway", "start"],
        environment: {
          INJECT: "ok\nExecStartPre=/bin/touch /tmp/oc15789_rce",
        },
      }),
    ).toThrow(/CR or LF/);
  });

  it("never persists raw vault key material in a unit", () => {
    const unit = buildSystemdUnit({
      description: "EasyClaw Gateway",
      programArguments: ["/usr/bin/openclaw", "gateway"],
      environment: {
        OPENCLAW_VAULT_KEY: "raw-key-material",
        EASY_VAULT_KEY_FILE: "/run/credentials/easy-vault",
      },
    });
    expect(unit).not.toContain("raw-key-material");
    expect(unit).toContain("EASY_VAULT_KEY_FILE=/run/credentials/easy-vault");
  });

  it("never persists raw vault key material under the EASY spelling either", () => {
    // The canon pair means the boot-time alias mapping copies a KEK supplied
    // under one spelling into the other, so the unit writer sees both.
    const unit = buildSystemdUnit({
      description: "EasyClaw Gateway",
      programArguments: ["/usr/bin/openclaw", "gateway"],
      environment: {
        EASY_VAULT_KEY: "raw-key-material",
        EASY_VAULT_KEY_FILE: "/run/credentials/easy-vault",
      },
    });
    expect(unit).not.toContain("raw-key-material");
    expect(unit).toContain("EASY_VAULT_KEY_FILE=/run/credentials/easy-vault");
  });
});
