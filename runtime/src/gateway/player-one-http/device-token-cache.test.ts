import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  approveDevicePairing,
  getPairedDevice,
  removePairedDevice,
  requestDevicePairing,
  revokeDeviceToken,
} from "../../infra/device-pairing.js";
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
});
