import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PairedDevice } from "../infra/device-pairing.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { resolvePairingPaths } from "../infra/pairing-files.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import {
  createPairedDeviceNamesInUseMigration,
  PAIRED_DEVICE_NAMES_IN_USE_EVENT,
  PAIRED_DEVICE_NAMES_IN_USE_ID,
} from "./2026-11-18-paired-device-names-in-use.js";
import { PLAYER_ONE_MIGRATIONS, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * The one-time pass that gave each paired device in use its plain name,
 * driven through the common runner as boot drives it: it renames the live
 * device and the duplicate that held its name, leaves a name given by hand,
 * runs once, and waits on a store it cannot read.
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
let stateDir: string;
let savedStateDir: string | undefined;
let lines: string[];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };

function boot() {
  return runPlayerOneMigrations({ migrations: [createPairedDeviceNamesInUseMigration({ baseDir: stateDir })], log });
}

function pairedPath(): string {
  return resolvePairingPaths(stateDir, "devices").pairedPath;
}

function writePaired(rows: Record<string, PairedDevice> | string): void {
  fs.mkdirSync(path.dirname(pairedPath()), { recursive: true });
  fs.writeFileSync(pairedPath(), typeof rows === "string" ? rows : JSON.stringify(rows, null, 2));
}

function shownNames(): Record<string, string | undefined> {
  const rows = JSON.parse(fs.readFileSync(pairedPath(), "utf8")) as Record<string, PairedDevice>;
  return Object.fromEntries(Object.values(rows).map((row) => [row.deviceId, row.label ?? row.displayName]));
}

function row(deviceId: string, extra: Partial<PairedDevice>): PairedDevice {
  return {
    deviceId,
    publicKey: `${deviceId}-key`,
    displayName: "Brave on Windows",
    role: "node",
    createdAtMs: 1_000,
    approvedAtMs: 1_000,
    hardware: `${deviceId} hardware`,
    ...extra,
  };
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "paired-device-names-in-use-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closePlayerOneDb();
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closePlayerOneDb();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the one-time pass that gives each paired device in use its plain name", () => {
  it("is registered with the common runner, which every install runs at boot", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(PAIRED_DEVICE_NAMES_IN_USE_ID);
  });

  it("gives the live device the plain name its dead row held, keeps a hand-given name, and runs once", () => {
    writePaired({
      dead: row("dead", { createdAtMs: 1_000, lastConnectedAtMs: 2_000 }),
      live: row("live", {
        createdAtMs: 3_000,
        lastConnectedAtMs: 9_000,
        label: "Brave on Windows (2)",
        labelNumbered: true,
      }),
      kitchen: row("kitchen", { label: "Kitchen", lastConnectedAtMs: 9_500 }),
    });

    const summary = boot();

    expect(summary.results).toEqual([
      expect.objectContaining({ id: PAIRED_DEVICE_NAMES_IN_USE_ID, outcome: "ran", verified: true }),
    ]);
    expect(shownNames()).toEqual({ dead: "Brave on Windows (2)", live: "Brave on Windows", kitchen: "Kitchen" });
    const rows = JSON.parse(fs.readFileSync(pairedPath(), "utf8")) as Record<string, PairedDevice>;
    // Nothing but the names moved: the rest of each row is as it was.
    expect(rows.live).toMatchObject({ publicKey: "live-key", hardware: "live hardware", lastConnectedAtMs: 9_000 });
    expect(rows.live?.labelNumbered).toBeUndefined();
    expect(rows.dead?.labelNumbered).toBe(true);
    expect(lines.filter((line) => line.includes(PAIRED_DEVICE_NAMES_IN_USE_EVENT))).toEqual([
      expect.stringContaining(`evt=${PAIRED_DEVICE_NAMES_IN_USE_EVENT} renamed=2 devices=dead,live`),
    ]);
    // A device's name can carry its owner's, so the line names ids only.
    expect(lines.join("\n")).not.toContain("Brave on Windows");

    // Once: a later boot that finds another device in use renames nothing.
    const before = fs.readFileSync(pairedPath(), "utf8");
    const rowsNow = JSON.parse(before) as Record<string, PairedDevice>;
    writePaired({ ...rowsNow, dead: { ...row("dead", {}), ...rowsNow.dead, lastConnectedAtMs: 99_000 } });
    const written = fs.readFileSync(pairedPath(), "utf8");
    expect(boot().results[0]?.outcome).toBe("already-marked");
    expect(fs.readFileSync(pairedPath(), "utf8")).toBe(written);
  });

  it("marks an install with no paired devices, or one already in this shape, without writing", () => {
    expect(boot().results[0]).toMatchObject({ outcome: "adopted", verified: true });
    expect(fs.existsSync(pairedPath())).toBe(false);
  });

  it("waits, writing nothing, while paired.json is there and cannot be read", () => {
    writePaired("{ not json");

    expect(boot().results[0]?.outcome).toBe("deferred");
    expect(fs.readFileSync(pairedPath(), "utf8")).toBe("{ not json");
    expect(boot().results[0]?.outcome).toBe("deferred");
  });
});
