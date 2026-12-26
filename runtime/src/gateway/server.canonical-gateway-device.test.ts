import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { writeConfigFile } from "../config/config.js";
import {
  PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME,
  resolveCanonicalGatewayDeviceIdentity,
} from "../infra/canonical-gateway-device.js";
import { getPairedDevice, listDevicePairing, updatePairedDeviceMetadata } from "../infra/device-pairing.js";
import { resolvePairingPaths } from "../infra/pairing-files.js";
import { callGateway } from "./call.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "./protocol/client-info.js";
import { connectReq, createGatewaySuiteHarness, installGatewayTestHooks, rpcReq } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

describe("canonical gateway device startup", () => {
  test("boots paired and accepts sequential and parallel callers with node/linux metadata", async () => {
    const token = "canonical-gateway-device-test-token"; // secret-scan-ok -- fixed test credential
    const harness = await createGatewaySuiteHarness({
      serverOptions: { auth: { mode: "token", token } },
    });
    const stateDir = process.env.PLAYER_ONE_STATE_DIR;
    if (!stateDir) {
      throw new Error("PLAYER_ONE_STATE_DIR is required by the gateway test harness");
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
        displayName: PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME,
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
      expect(paired).toMatchObject({ displayName: PLAYER_ONE_INTERNAL_NETWORK_DEVICE_NAME });
      expect(paired?.platform).toBeUndefined();
      expect(paired?.deviceFamily).toBeUndefined();
    } finally {
      await harness.close();
    }
  });

  test("removes an old temporary copy from the device store, the node store, and state files", async () => {
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const copies: string[] = [];
    for (const store of ["devices", "nodes"]) {
      const { dir, pairedPath } = resolvePairingPaths(undefined, store);
      const copy = `${pairedPath}.${randomUUID()}.tmp`;
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(copy, "{}");
      await fs.utimes(copy, old, old);
      copies.push(copy);
    }
    const stateDir = process.env.PLAYER_ONE_STATE_DIR;
    if (!stateDir) {
      throw new Error("PLAYER_ONE_STATE_DIR is required by the gateway test harness");
    }
    for (const rel of [
      `node.json.${randomUUID()}.tmp`,
      `.1p.json.previous.1234.${randomUUID()}.tmp`,
      path.join("credentials", `gateway-cli-token.${randomUUID()}.tmp`),
      path.join("rclone", `rclone.conf.${randomUUID()}.tmp`),
      path.join("push", `apns-registrations.json.${randomUUID()}.tmp`),
    ]) {
      const copy = path.join(stateDir, rel);
      await fs.mkdir(path.dirname(copy), { recursive: true });
      await fs.writeFile(copy, "{}");
      await fs.utimes(copy, old, old);
      copies.push(copy);
    }

    const harness = await createGatewaySuiteHarness();
    try {
      for (const copy of copies) {
        await vi.waitFor(async () => expect(await fs.readdir(path.dirname(copy))).not.toContain(path.basename(copy)));
      }
      const { dir, pairedPath } = resolvePairingPaths(undefined, "devices");
      expect(await fs.readdir(dir)).toContain(path.basename(pairedPath));
    } finally {
      await harness.close();
    }
  });

  test("authorizes ACP bootstrap when loopback is configured as a trusted proxy", async () => {
    const token = "canonical-acp-bootstrap-test-token"; // secret-scan-ok -- fixed test credential
    await writeConfigFile({
      gateway: {
        trustedProxies: ["127.0.0.1", "::1"],
      },
    });
    const harness = await createGatewaySuiteHarness({
      serverOptions: { auth: { mode: "token", token } },
    });
    const url = `ws://127.0.0.1:${harness.port}`;
    const sessionKey = "agent:main:acp:trusted-proxy-bootstrap";

    try {
      const patched = await callGateway<{
        ok: true;
        key: string;
        entry: { sessionId?: string; spawnedBy?: string; label?: string };
      }>({
        url,
        token,
        method: "sessions.patch",
        params: {
          key: sessionKey,
          failIfExists: true,
          spawnedBy: "agent:main:main",
          label: "trusted-proxy-bootstrap",
        },
      });
      expect(patched).toMatchObject({
        ok: true,
        key: sessionKey,
        entry: {
          spawnedBy: "agent:main:main",
          label: "trusted-proxy-bootstrap",
        },
      });
      expect(patched.entry.sessionId).toEqual(expect.any(String));

      const stateDir = process.env.PLAYER_ONE_STATE_DIR;
      if (!stateDir) {
        throw new Error("PLAYER_ONE_STATE_DIR is required by the gateway test harness");
      }
      const ordinaryWs = await harness.openWs();
      try {
        const connected = await connectReq(ordinaryWs, {
          token,
          client: {
            id: GATEWAY_CLIENT_IDS.TEST,
            version: "1.0.0",
            platform: "test",
            mode: GATEWAY_CLIENT_MODES.TEST,
          },
          role: "operator",
          scopes: ["operator.admin"],
          deviceIdentityPath: path.join(stateDir, "identity", "device.json"),
        });
        expect(connected.ok).toBe(true);

        const denied = await rpcReq(ordinaryWs, "sessions.patch", {
          key: "agent:main:acp:ordinary-client",
          spawnedBy: "agent:main:main",
        });
        expect(denied.ok).toBe(false);
        expect(denied.error?.message ?? "").toContain("unavailable ACP session");
      } finally {
        ordinaryWs.close();
      }

      await expect(
        callGateway({
          url,
          token,
          method: "sessions.delete",
          params: {
            key: sessionKey,
            internalDeleteKind: "ephemeral",
            deleteTranscript: true,
            emitLifecycleHooks: false,
          },
        }),
      ).resolves.toMatchObject({ ok: true });
    } finally {
      await harness.close();
    }
  });
});
