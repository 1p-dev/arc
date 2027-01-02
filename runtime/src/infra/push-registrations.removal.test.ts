import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("./push-voip-tokens.js", () => ({
  removeVoipTokensForDevices: vi.fn(async () => {
    throw new Error("the VoIP token file could not be written");
  }),
  removeVoipTokensOfOtherUsers: vi.fn(async () => 0),
  voipRefKeyOf: vi.fn(async () => undefined),
}));

const { listPushRegistrations, registerPushToken, removePushRegistrationsForDevices } =
  await import("./push-registrations.js");
const { loadApnsRegistration, registerApnsToken } = await import("./push-apns.js");

describe("removing a device's tokens", () => {
  it("still removes its own registrations and APNs wake entry when the VoIP token file fails, and says it failed", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-push-removal-"));
    await registerPushToken({
      deviceId: "phone-1",
      userId: null,
      token: "a".repeat(64), // secret-scan-ok: a made-up value for the test
      kind: "apns",
      appId: "playerone.sidekick",
      baseDir,
    });
    await registerApnsToken({
      nodeId: "phone-1",
      token: "a".repeat(64), // secret-scan-ok: a made-up value for the test
      topic: "dev.1p.sidekick",
      environment: "production",
      baseDir,
    });
    await expect(removePushRegistrationsForDevices(["phone-1"], baseDir)).rejects.toThrow("VoIP token file");
    expect(await listPushRegistrations(baseDir)).toEqual([]);
    expect(await loadApnsRegistration("phone-1", baseDir)).toBeNull();
  });
});
