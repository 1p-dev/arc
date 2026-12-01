import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeRetiresPlatformDeviceToken, openPlatformTokenConnection } from "./platform-token-connection.js";

/**
 * A connection on an instance token lives until the token it last showed expires, plus the 30 seconds of skew the
 * check allows; a renewal moves that, and a closed socket stops it (contract v1, section 3).
 */

const T0 = 1_800_000_000_000;

describe("a connection on an instance token", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function open(expiresAtMs: number) {
    const onExpired = vi.fn();
    const connection = openPlatformTokenConnection({
      claims: { subject: "person-1", deviceId: "device-1", expiresAtMs },
      onExpired,
    });
    return { connection, onExpired };
  }

  it("is closed once exp and the skew have passed without a renewal, and not a moment before", () => {
    const { onExpired } = open(T0 + 300_000);
    vi.advanceTimersByTime(329_999);
    expect(onExpired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it("lives on the renewed token's exp", () => {
    const { connection, onExpired } = open(T0 + 300_000);
    vi.advanceTimersByTime(240_000);
    connection.renew(T0 + 540_000);
    expect(connection.expiresAtMs()).toBe(T0 + 540_000);
    vi.advanceTimersByTime(100_000);
    expect(onExpired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(230_000);
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it("stops its clock when the socket closes", () => {
    const { connection, onExpired } = open(T0 + 300_000);
    connection.end();
    vi.advanceTimersByTime(3_600_000);
    expect(onExpired).not.toHaveBeenCalled();
    connection.renew(T0 + 7_200_000);
    vi.advanceTimersByTime(7_200_000);
    expect(onExpired).not.toHaveBeenCalled();
  });

  it("never expires inside the call that opens it, even on a token already in its skew", () => {
    const { onExpired } = open(T0 - 30_000);
    expect(onExpired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it("waits out a far deadline in steps rather than firing at once", () => {
    const { onExpired } = open(T0 + 40 * 24 * 3_600_000);
    vi.advanceTimersByTime(30 * 24 * 3_600_000);
    expect(onExpired).not.toHaveBeenCalled();
  });
});

describe("closing a connection on an instance token", () => {
  const platformToken = { subject: "person-1" };
  const operator = (deviceId: string, signedIn = true) => ({
    connect: { role: "operator", device: { id: deviceId } },
    ...(signedIn ? { internal: { platformToken } } : {}),
  });

  const node = (deviceId: string) => ({
    connect: { role: "node", device: { id: deviceId } },
    internal: { platformToken },
  });

  it("retires the device's operator token when it was the device's last operator connection", () => {
    const closing = operator("phone");
    expect(closeRetiresPlatformDeviceToken(closing, [closing, operator("laptop"), node("phone")])).toBe("operator");
  });

  it("leaves it to a newer operator connection of the same device, as a reconnect has", () => {
    const closing = operator("phone");
    expect(closeRetiresPlatformDeviceToken(closing, [closing, operator("phone")])).toBeNull();
  });

  it("retires the phone's node token with its last node connection, and leaves it to a newer one", () => {
    const closing = node("phone");
    expect(closeRetiresPlatformDeviceToken(closing, [closing, operator("phone")])).toBe("node");
    expect(closeRetiresPlatformDeviceToken(closing, [closing, node("phone")])).toBeNull();
  });

  it("leaves it when the closing connection did not sign in with an instance token", () => {
    const paired = operator("browser", false);
    expect(closeRetiresPlatformDeviceToken(paired, [paired])).toBeNull();
  });
});
