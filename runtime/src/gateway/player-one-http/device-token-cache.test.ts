import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approveDevicePairing,
  getPairedDevice,
  removePairedDevice,
  requestDevicePairing,
  revokeDeviceToken,
} from "../../infra/device-pairing.js";

const readFileSyncFailure = vi.hoisted(() => {
  const holder: {
    match: ((filePath: string) => NodeJS.ErrnoException | null) | null;
    wrapFs: (actual: typeof import("node:fs")) => typeof import("node:fs");
  } = {
    match: null,
    wrapFs: (actual) => {
      const wrappedReadFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
        const target = typeof args[0] === "string" ? args[0] : "";
        const err = holder.match?.(target);
        if (err) {
          throw err;
        }
        return actual.readFileSync(...args);
      }) as typeof actual.readFileSync;
      return {
        ...actual,
        readFileSync: wrappedReadFileSync,
        default: {
          ...actual,
          readFileSync: wrappedReadFileSync,
        },
      } as typeof import("node:fs");
    },
  };
  return holder;
});

vi.mock("fs", async (importOriginal) => readFileSyncFailure.wrapFs(await importOriginal<typeof import("node:fs")>()));
vi.mock("node:fs", async (importOriginal) =>
  readFileSyncFailure.wrapFs(await importOriginal<typeof import("node:fs")>()),
);

import { authorizesOperatorWrite, invalidateDeviceTokenCache } from "./handler.js";

describe("HTTP operator device token cache invalidation", () => {
  let stateDir = "";
  let prevStateDir: string | undefined;
  let prevToken: string | undefined;

  beforeEach(() => {
    stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "device-token-cache-")));
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevToken = process.env.PLAYER_ONE_GATEWAY_TOKEN;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_GATEWAY_TOKEN = "shared-runtime-token-test"; // secret-scan-ok: test fixture
    invalidateDeviceTokenCache();
  });

  afterEach(() => {
    readFileSyncFailure.match = null;
    invalidateDeviceTokenCache();
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevToken === undefined) {
      delete process.env.PLAYER_ONE_GATEWAY_TOKEN;
    } else {
      process.env.PLAYER_ONE_GATEWAY_TOKEN = prevToken;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  async function pairOperator(deviceId: string): Promise<string> {
    const req = await requestDevicePairing(
      {
        deviceId,
        publicKey: `${deviceId}-pub`,
        role: "operator",
        scopes: ["operator.read", "operator.write"],
      },
      stateDir,
    );
    await approveDevicePairing(req.request.requestId, stateDir);
    const paired = await getPairedDevice(deviceId, stateDir);
    const issued = paired?.tokens?.operator?.token ?? "";
    expect(issued).toBeTruthy();
    return issued;
  }

  it("drops cached HTTP bearer tokens immediately on revokeDeviceToken", async () => {
    const token = await pairOperator("dev-revoke-now");
    const req = { headers: { authorization: `Bearer ${token}` } };

    expect(authorizesOperatorWrite(req)).toBe(true);
    await revokeDeviceToken({ deviceId: "dev-revoke-now", role: "operator", baseDir: stateDir });
    expect(authorizesOperatorWrite(req)).toBe(false);
  });

  it("drops cached HTTP bearer tokens immediately on removePairedDevice", async () => {
    const token = await pairOperator("dev-remove-now");
    const req = { headers: { authorization: `Bearer ${token}` } };

    expect(authorizesOperatorWrite(req)).toBe(true);
    await removePairedDevice("dev-remove-now", stateDir, { revoke: true });
    expect(authorizesOperatorWrite(req)).toBe(false);
  });

  it("excludes devices listed in devices/revoked.json even when paired.json retains an unrevoked entry", async () => {
    const token = await pairOperator("dev-revoked-file");
    const req = { headers: { authorization: `Bearer ${token}` } };

    expect(authorizesOperatorWrite(req)).toBe(true);
    fs.writeFileSync(path.join(stateDir, "devices", "revoked.json"), JSON.stringify(["dev-revoked-file"]));
    expect(authorizesOperatorWrite(req)).toBe(false);
  });

  it("fails closed when devices/revoked.json is malformed", async () => {
    const token = await pairOperator("dev-corrupt-revoked");
    const req = { headers: { authorization: `Bearer ${token}` } };

    expect(authorizesOperatorWrite(req)).toBe(true);
    fs.writeFileSync(path.join(stateDir, "devices", "revoked.json"), "{not-valid-json");
    expect(authorizesOperatorWrite(req)).toBe(false);
  });

  it.each([
    ["revoked.json", "EMFILE"],
    ["revoked.json", "EACCES"],
    ["paired.json", "EMFILE"],
    ["paired.json", "EACCES"],
  ] as const)("does not cache an empty device token map after a failed %s read (%s)", async (fileName, code) => {
    const token = await pairOperator(`dev-cache-${fileName}-${code}`);
    const req = { headers: { authorization: `Bearer ${token}` } };
    fs.writeFileSync(path.join(stateDir, "devices", "revoked.json"), "[]");
    invalidateDeviceTokenCache();

    const suffix = path.join("devices", fileName);
    readFileSyncFailure.match = (target) => {
      if (!target.endsWith(suffix)) {
        return null;
      }
      const err = new Error(`${code}: ${target}`) as NodeJS.ErrnoException;
      err.code = code;
      err.path = target;
      return err;
    };
    expect(authorizesOperatorWrite(req)).toBe(false);

    // Once readable again with unchanged file metadata, no stale empty map is served.
    readFileSyncFailure.match = null;
    expect(authorizesOperatorWrite(req)).toBe(true);
  });
});
