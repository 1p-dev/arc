import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  EASY_INTERNAL_NETWORK_DEVICE_NAME,
  resolveCanonicalGatewayDeviceIdentity,
} from "../infra/canonical-gateway-device.js";
import {
  getPairedDevice,
  listDevicePairing,
  updatePairedDeviceMetadata,
} from "../infra/device-pairing.js";
import { connectReq, createGatewaySuiteHarness, installGatewayTestHooks } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

describe("canonical gateway device startup", () => {
  test("boots paired and accepts sequential and parallel callers with node/linux metadata", async () => {
    const token = "canonical-gateway-device-test-token"; // secret-scan-ok -- fixed test credential
    const harness = await createGatewaySuiteHarness({
      serverOptions: { auth: { mode: "token", token } },
    });
    const stateDir = process.env.OPENCLAW_STATE_DIR;
    if (!stateDir) {
      throw new Error("OPENCLAW_STATE_DIR is required by the gateway test harness");
    }
    const identity = resolveCanonicalGatewayDeviceIdentity(stateDir);
    const identityPath = path.join(stateDir, "identity", "device.json");

    const connect = async (platform: "node" | "linux") => {
      const ws = await harness.openWs();
      const response = await connectReq(ws, {
        token,
        client: {
          id: "test",
          version: "1.0.0",
          platform,
          mode: "test",
        },
        role: "operator",
        scopes: ["operator.admin", "operator.approvals"],
        deviceIdentityPath: identityPath,
      });
      return { response, ws };
    };

    try {
      const bootPairing = await getPairedDevice(identity.deviceId, stateDir);
      expect(bootPairing).toMatchObject({
        displayName: EASY_INTERNAL_NETWORK_DEVICE_NAME,
        role: "operator",
      });

      // Reproduce an upgraded tenant whose existing reserved record was pinned
      // by the old plugin caller before the boot reconciliation existed.
      await updatePairedDeviceMetadata(
        identity.deviceId,
        { displayName: "node", platform: "node", deviceFamily: "linux" },
        stateDir,
      );

      const first = await connect("node");
      expect(first.response.ok).toBe(true);
      first.ws.close();
      const second = await connect("linux");
      expect(second.response.ok).toBe(true);
      second.ws.close();

      await updatePairedDeviceMetadata(identity.deviceId, { platform: "node" }, stateDir);
      const [parallelNode, parallelLinux] = await Promise.all([connect("node"), connect("linux")]);
      expect(parallelNode.response.ok).toBe(true);
      expect(parallelLinux.response.ok).toBe(true);
      parallelNode.ws.close();
      parallelLinux.ws.close();

      const list = await listDevicePairing(stateDir);
      expect(list.pending.filter((pending) => pending.deviceId === identity.deviceId)).toEqual([]);
      const paired = list.paired.find((device) => device.deviceId === identity.deviceId);
      expect(paired).toMatchObject({ displayName: EASY_INTERNAL_NETWORK_DEVICE_NAME });
      expect(paired?.platform).toBeUndefined();
      expect(paired?.deviceFamily).toBeUndefined();
    } finally {
      await harness.close();
    }
  });
});
