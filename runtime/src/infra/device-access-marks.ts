import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type AccessEndingsStore = {
  count: number;
  devices: Map<string, number>;
  users: Map<string, { at: number; keptDeviceId: string | null }>;
};

// Process-wide, because the handshake, pairing store, and auth routes may load across module graphs.
export function getAccessEndingsStore(): AccessEndingsStore {
  return resolveGlobalSingleton<AccessEndingsStore>(Symbol.for("player-one.gateway.deviceAccessEndings"), () => ({
    count: 0,
    devices: new Map(),
    users: new Map(),
  }));
}

/** Taken before a connect's credential is checked, for `deviceAccessEndedSince` once its handshake is done. */
export function deviceAccessMark(): number {
  return getAccessEndingsStore().count;
}

/** Record synchronously before persisting removal/revocation and closing live sockets. */
export function recordDeviceAccessEnded(...rawIds: ReadonlyArray<string | undefined>): void {
  const ids = rawIds.map((id) => id?.trim() ?? "").filter((id) => id.length > 0);
  if (ids.length === 0) {
    return;
  }
  const endings = getAccessEndingsStore();
  endings.count += 1;
  for (const id of ids) {
    endings.devices.set(id, endings.count);
  }
}

/**
 * Whether this device's access, or its person's, ended while its handshake ran. Closing connections reaches only the
 * registered ones, so a connect asks this in the same breath as it registers.
 */
export function deviceAccessEndedSince(
  mark: number,
  who: { deviceId: string; platformDeviceId?: string; userId?: string },
): boolean {
  const endings = getAccessEndingsStore();
  if ((endings.devices.get(who.deviceId) ?? 0) > mark) {
    return true;
  }
  if (who.platformDeviceId && (endings.devices.get(who.platformDeviceId) ?? 0) > mark) {
    return true;
  }
  const user = who.userId ? endings.users.get(who.userId) : undefined;
  return user !== undefined && user.at > mark && user.keptDeviceId !== who.deviceId;
}
