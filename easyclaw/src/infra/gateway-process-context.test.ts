import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claimGatewayProcessOwnership, isGatewayProcess } from "./gateway-process-context.js";

const ownershipKey = Symbol.for("openclaw.gatewayProcessOwnership");
const ownershipStore = globalThis as Record<PropertyKey, unknown>;

function clearOwnershipState(): void {
  delete ownershipStore[ownershipKey];
}

describe("gateway process context", () => {
  beforeEach(clearOwnershipState);
  afterEach(clearOwnershipState);

  it("defaults to unowned regardless of argv or inherited environment hints", () => {
    const originalArgv = process.argv;
    const originalShell = process.env.OPENCLAW_SHELL;
    const originalNoRespawn = process.env.OPENCLAW_NO_RESPAWN;
    try {
      process.argv = [...originalArgv, "gateway"];
      process.env.OPENCLAW_SHELL = "exec";
      process.env.OPENCLAW_NO_RESPAWN = "1";

      expect(isGatewayProcess()).toBe(false);
    } finally {
      process.argv = originalArgv;
      if (originalShell === undefined) {
        delete process.env.OPENCLAW_SHELL;
      } else {
        process.env.OPENCLAW_SHELL = originalShell;
      }
      if (originalNoRespawn === undefined) {
        delete process.env.OPENCLAW_NO_RESPAWN;
      } else {
        process.env.OPENCLAW_NO_RESPAWN = originalNoRespawn;
      }
    }
  });

  it("keeps ownership until every lifecycle claim is released", () => {
    const first = claimGatewayProcessOwnership();
    const second = claimGatewayProcessOwnership();

    expect(isGatewayProcess()).toBe(true);
    first.release();
    first.release();
    expect(isGatewayProcess()).toBe(true);
    second.release();
    expect(isGatewayProcess()).toBe(false);
    expect(ownershipStore[ownershipKey]).toBeUndefined();
  });

  it("does not pass ownership to a child process", () => {
    const claim = claimGatewayProcessOwnership();
    const child = spawnSync(
      process.execPath,
      [
        "-e",
        'process.stdout.write(String(Boolean(globalThis[Symbol.for("openclaw.gatewayProcessOwnership")])))',
      ],
      { encoding: "utf8" },
    );

    expect(child.status).toBe(0);
    expect(child.stdout).toBe("false");
    expect(isGatewayProcess()).toBe(true);
    claim.release();
  });

  it("fails closed on foreign-PID state and replaces it when claiming", () => {
    ownershipStore[ownershipKey] = {
      pid: process.pid + 1,
      owners: new Set([Symbol("foreign-owner")]),
    };

    expect(isGatewayProcess()).toBe(false);

    const claim = claimGatewayProcessOwnership();
    expect(isGatewayProcess()).toBe(true);
    expect(ownershipStore[ownershipKey]).toMatchObject({ pid: process.pid });
    claim.release();
    expect(isGatewayProcess()).toBe(false);
  });

  it("does not let a stale claim release replacement state", () => {
    const staleClaim = claimGatewayProcessOwnership();
    const replacement = {
      pid: process.pid,
      owners: new Set([Symbol("replacement-owner")]),
    };
    ownershipStore[ownershipKey] = replacement;

    staleClaim.release();

    expect(ownershipStore[ownershipKey]).toBe(replacement);
    expect(isGatewayProcess()).toBe(true);
  });

  it("fails closed on malformed current-PID state", () => {
    ownershipStore[ownershipKey] = {
      pid: process.pid,
      owners: new Set(["spoofed-owner"]),
    };

    expect(isGatewayProcess()).toBe(false);
  });
});
