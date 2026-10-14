export type MatrixManagedDeviceInfo = {
  deviceId: string;
  displayName: string | null;
  current: boolean;
};

export type MatrixDeviceHealthSummary = {
  currentDeviceId: string | null;
  stalePlayerOneDevices: MatrixManagedDeviceInfo[];
  currentPlayerOneDevices: MatrixManagedDeviceInfo[];
};

const PLAYER_ONE_DEVICE_NAME_PREFIX = "Player One ";

/**
 * The prefix an older build named the devices it logged in with (`OpenClaw
 * Gateway`). The homeserver keeps a device's name, so one named so is still
 * ours (operator ruling 45). A copy of the canon's
 * `LEGACY_MATRIX_MANAGED_DEVICE_NAME_PREFIXES`, pinned by
 * `src/canon/legacy-names.extension-parity.test.ts`.
 */
const LEGACY_DEVICE_NAME_PREFIXES = ["OpenClaw "] as const;

export function isPlayerOneManagedMatrixDevice(displayName: string | null | undefined): boolean {
  return [PLAYER_ONE_DEVICE_NAME_PREFIX, ...LEGACY_DEVICE_NAME_PREFIXES].some(
    (prefix) => displayName?.startsWith(prefix) === true,
  );
}

export function summarizeMatrixDeviceHealth(devices: MatrixManagedDeviceInfo[]): MatrixDeviceHealthSummary {
  const currentDeviceId = devices.find((device) => device.current)?.deviceId ?? null;
  const playerOneDevices = devices.filter((device) => isPlayerOneManagedMatrixDevice(device.displayName));
  return {
    currentDeviceId,
    stalePlayerOneDevices: playerOneDevices.filter((device) => !device.current),
    currentPlayerOneDevices: playerOneDevices.filter((device) => device.current),
  };
}
