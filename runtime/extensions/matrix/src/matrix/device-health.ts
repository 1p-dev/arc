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

export function isPlayerOneManagedMatrixDevice(displayName: string | null | undefined): boolean {
  return displayName?.startsWith(PLAYER_ONE_DEVICE_NAME_PREFIX) === true;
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
