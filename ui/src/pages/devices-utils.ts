/** A device is stale when it is not connected and has not been seen for this long. */
export const STALE_DEVICE_DAYS = 14;
export const STALE_DEVICE_WINDOW_MS = STALE_DEVICE_DAYS * 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

interface DeviceActivity {
  createdAtMs?: number;
  approvedAtMs?: number;
  lastConnectedAtMs?: number;
  /** The runtime's own verdict; trusted over the timestamps when present. */
  connected?: boolean;
  stale?: boolean;
  tokens?: Record<
    string,
    {
      createdAtMs?: number;
      rotatedAtMs?: number;
      lastUsedAtMs?: number;
    }
  >;
}

interface DeviceReservation {
  deviceId: string;
  reserved?: boolean;
}

export function isRevocableOtherDevice(
  device: DeviceReservation,
  currentDeviceId: string | null,
): boolean {
  return device.deviceId !== currentDeviceId && device.reserved !== true;
}

export function lastUsedMs(device: DeviceActivity): number {
  let mostRecentMs = 0;
  for (const token of Object.values(device.tokens ?? {})) {
    mostRecentMs = Math.max(
      mostRecentMs,
      token?.lastUsedAtMs ?? 0,
      token?.rotatedAtMs ?? 0,
      token?.createdAtMs ?? 0,
    );
  }
  return mostRecentMs || device.approvedAtMs || device.createdAtMs || 0;
}

/**
 * The stamp the staleness question is asked of: when the device last connected,
 * or -- for one that never managed a connection -- when it was paired. Mirrors
 * the runtime's own rule (`isPairedDeviceStale` in infra/device-pairing.ts) so
 * the count in the confirm matches what a sweep actually forgets.
 */
export function staleSinceMs(device: DeviceActivity): number | undefined {
  const since = device.lastConnectedAtMs ?? device.createdAtMs;
  return typeof since === "number" && Number.isFinite(since) ? since : undefined;
}

/**
 * Stale means "safe to tidy away": not connected now, and not seen for a
 * fortnight. A connected device is never stale, whatever its timestamps say,
 * and the runtime's own verdict wins when the payload carries one.
 */
export function isStaleDevice(
  device: DeviceActivity,
  nowMs: number,
  staleWindowMs = STALE_DEVICE_WINDOW_MS,
): boolean {
  if (device.connected === true) return false;
  if (typeof device.stale === "boolean") return device.stale;
  const since = staleSinceMs(device);
  if (since === undefined) return false;
  return nowMs - since > staleWindowMs;
}

/** The note a stale row carries under its name, or null when it is not stale. */
export function staleNote(device: DeviceActivity, nowMs: number): string | null {
  if (!isStaleDevice(device, nowMs)) return null;
  const connected = device.lastConnectedAtMs;
  if (typeof connected !== "number" || !Number.isFinite(connected) || connected <= 0) {
    return "never connected";
  }
  const days = Math.max(1, Math.floor((nowMs - connected) / DAY_MS));
  return `not seen for ${days} day${days === 1 ? "" : "s"}`;
}
