export const INACTIVE_DEVICE_DAYS = 30;
export const INACTIVE_DEVICE_WINDOW_MS = INACTIVE_DEVICE_DAYS * 24 * 60 * 60 * 1000;

interface DeviceActivity {
  createdAtMs?: number;
  approvedAtMs?: number;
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

export function isInactiveDevice(
  device: DeviceActivity,
  nowMs: number,
  inactiveWindowMs = INACTIVE_DEVICE_WINDOW_MS,
): boolean {
  return lastUsedMs(device) < nowMs - inactiveWindowMs;
}
