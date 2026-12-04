import { describe, expect, it } from "vitest";
import { resolvePlatformDeviceSignIn } from "./platform-device-sign-in.js";

/**
 * `gateway.auth.platformDeviceSignIn`: unset, it follows sign-in with Player One (on for a hosted instance, off for
 * self-hosted Arc), and the owner can turn it off, or on, where it can work.
 */

describe("device sign-in through the platform", () => {
  it("is on by default where sign-in with Player One is configured", () => {
    expect(resolvePlatformDeviceSignIn({ configured: undefined, playerOneSignIn: true })).toEqual({
      enabled: true,
      source: "default",
    });
  });

  it("is off by default where it is not, as on self-hosted Arc", () => {
    expect(resolvePlatformDeviceSignIn({ configured: undefined, playerOneSignIn: false })).toEqual({
      enabled: false,
      source: "default",
    });
  });

  it("is turned off by the owner on an install with sign-in with Player One", () => {
    expect(resolvePlatformDeviceSignIn({ configured: false, playerOneSignIn: true })).toEqual({
      enabled: false,
      source: "config",
    });
  });

  it("is turned on by the owner where it can work", () => {
    expect(resolvePlatformDeviceSignIn({ configured: true, playerOneSignIn: true })).toEqual({
      enabled: true,
      source: "config",
    });
  });

  it("stays off when turned on without sign-in with Player One, and says why", () => {
    expect(resolvePlatformDeviceSignIn({ configured: true, playerOneSignIn: false })).toEqual({
      enabled: false,
      source: "config",
      unavailable: true,
    });
  });
});
