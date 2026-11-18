import { GATEWAY_CLIENT_IDS } from "../gateway/protocol/client-info.js";
import type { GatewayRole } from "../gateway/role-policy.js";
import {
  DEVICE_LABEL_MAX_CHARS,
  deviceNameKey,
  numberedDeviceName,
  resolveShownDeviceName,
} from "../shared/device-name.js";

/**
 * Which paired device keeps a name that several of them would show.
 *
 * No two paired devices show one name (operator ruling 2026-11-17), so where
 * two would, one is numbered: "Brave on Windows (2)". This module decides which
 * one keeps the plain name, by the operator's ruling of 2026-11-18: the device
 * in use keeps it, and the duplicates nobody uses take the numbers. The first
 * rule gave it to the device that held it first, which on mai left the live
 * Brave as "Brave on Windows (18)" behind seventeen dead rows.
 *
 * - **In use** is the most recently connected, or the newest when none has
 *   connected. A Sidekick computer or browser comes before a browser sign-in
 *   of the same name, whatever their times: the name is what an agent passes
 *   as `node`, and only the former is reached by it. A browser holds both, its
 *   sign-in and its extension, under one name, and the sign-in reconnects on
 *   every page load, so it would otherwise always win the name an agent needs.
 * - **Only a name the system gave is moved.** The machine's own name and a
 *   number this store gave it are the system's; a name the operator or an
 *   agent set by hand is theirs and is never renamed, and neither are the
 *   names of the runtime's own connections.
 * - **Two live devices never swap names.** At pairing and at a connect, a name
 *   moves only off a device that is not connected and is stale or the same
 *   machine (`deviceGivingNameTo`), because a name moved between two working
 *   computers sends what an agent, a memory or a scheduled job meant for one
 *   to the other. Only the one-time pass ranks by use outright.
 *
 * Pure: the store (`device-pairing.ts`) reads and writes, and calls this at
 * pairing, at a connect, at boot and in the one-time pass that gave mai's live
 * devices their plain names (`migrations/2026-11-18-paired-device-names-in-use.ts`).
 */

/** The fields the naming reads. A `PairedDevice` is one. */
export type NamedPairedDevice = {
  deviceId: string;
  displayName?: string;
  label?: string;
  labelNumbered?: boolean;
  clientId?: string;
  machineId?: string;
  role?: string;
  roles?: string[];
  createdAtMs: number;
  lastConnectedAtMs?: number;
};

/** The name worked out for one device whose name changes. */
export type PairedDeviceRename = {
  deviceId: string;
  /** The name it showed. */
  from: string;
  /** The name it shows now. */
  to: string;
  /** The label to store: absent for the machine's own name. */
  label?: string;
  labelNumbered?: true;
};

const NODE_ROLE: GatewayRole = "node";

/** A name the operator or an agent gave by hand, which stands wherever it clashes. */
export function isDeviceNameGivenByHand(device: NamedPairedDevice): boolean {
  return Boolean(device.label?.trim()) && device.labelNumbered !== true;
}

/**
 * Whether the store may give this device another name: it shows the machine's
 * own name, or a number this store gave it, and it is not one of the runtime's
 * own connections (the reserved Internal Network device among them).
 */
export function isDeviceNameMovable(device: NamedPairedDevice): boolean {
  return (
    Boolean(device.displayName?.trim()) &&
    !isDeviceNameGivenByHand(device) &&
    device.clientId !== GATEWAY_CLIENT_IDS.GATEWAY_CLIENT
  );
}

/** A Sidekick computer or browser: the kind an agent reaches by name. */
function isReachedByName(device: NamedPairedDevice): boolean {
  return device.role === NODE_ROLE || (device.roles?.includes(NODE_ROLE) ?? false);
}

/** Negative when `a` is more in use than `b`, so sorting puts the device in use first. */
export function compareDevicesInUse(a: NamedPairedDevice, b: NamedPairedDevice): number {
  return (
    Number(isReachedByName(b)) - Number(isReachedByName(a)) ||
    (b.lastConnectedAtMs ?? -1) - (a.lastConnectedAtMs ?? -1) ||
    b.createdAtMs - a.createdAtMs ||
    a.deviceId.localeCompare(b.deviceId)
  );
}

/**
 * The device that gives its plain name to one being paired or connecting now,
 * if any: the device showing the machine's own name of `device`.
 *
 * A Sidekick device takes it from a browser sign-in, connected or not, and
 * never gives it to one. Otherwise the name moves only off a device that is
 * not connected right now and is stale (`isStale`, the Devices page's
 * fourteen days) or the same machine by `machineId`: a reinstall's dead row
 * gives way, a second computer that is asleep does not. With no
 * `connectedDeviceIds` (the CLI, which has no connection table) nothing of the
 * same kind gives way. Only a device whose own machine name is that name gives
 * it up, so a label "PC (2)" never yields to a machine called "PC-2".
 */
export function deviceGivingNameTo<T extends NamedPairedDevice>(
  device: NamedPairedDevice,
  others: readonly T[],
  params: { connectedDeviceIds?: ReadonlySet<string>; isStale: (holder: T) => boolean },
): T | undefined {
  const plain = device.displayName?.trim();
  if (!plain || !isDeviceNameMovable(device)) {
    return undefined;
  }
  const key = deviceNameKey(plain);
  const holder = others.find((other) => {
    const shown = other.deviceId === device.deviceId ? undefined : resolveShownDeviceName(other);
    return shown !== undefined && deviceNameKey(shown) === key;
  });
  if (!holder || !isDeviceNameMovable(holder) || deviceNameKey(holder.displayName?.trim() ?? "") !== key) {
    return undefined;
  }
  const byKind = Number(isReachedByName(device)) - Number(isReachedByName(holder));
  if (byKind !== 0) {
    return byKind > 0 ? holder : undefined;
  }
  const { connectedDeviceIds } = params;
  if (!connectedDeviceIds || connectedDeviceIds.has(holder.deviceId)) {
    return undefined;
  }
  const sameMachine = Boolean(device.machineId) && device.machineId === holder.machineId;
  return sameMachine || params.isStale(holder) ? holder : undefined;
}

/**
 * Every device's name with the device in use first, as the one-time pass gives
 * them: within each group of devices showing one machine's name, the one in use
 * gets the plain name and the rest numbers from 2 in order of use, skipping any
 * name another device holds. A hand-given name and the runtime's own are fixed,
 * and a group whose plain name one of them holds is numbered from its first.
 *
 * Returns only the devices whose name changes, so an empty answer is a store
 * already in this shape, and running it on its own answer returns nothing.
 */
export function planDeviceNamesInUse(
  devices: readonly NamedPairedDevice[],
  maxChars: number = DEVICE_LABEL_MAX_CHARS,
): PairedDeviceRename[] {
  const claimed = new Set<string>();
  const groups = new Map<string, NamedPairedDevice[]>();
  for (const device of devices) {
    if (isDeviceNameMovable(device)) {
      const key = deviceNameKey(device.displayName?.trim() ?? "");
      groups.set(key, [...(groups.get(key) ?? []), device]);
      continue;
    }
    const shown = resolveShownDeviceName(device);
    if (shown) {
      claimed.add(deviceNameKey(shown));
    }
  }
  const ordered = [...groups.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([key, group]) => ({ key, group: group.toSorted(compareDevicesInUse) }));

  // Every machine's own name goes to its device in use before any number is
  // given, so a number never takes a name some machine calls itself.
  const labels = new Map<string, string | undefined>();
  for (const { key, group } of ordered) {
    const [inUse] = group;
    if (inUse && !claimed.has(key)) {
      claimed.add(key);
      labels.set(inUse.deviceId, undefined);
    }
  }
  for (const { group } of ordered) {
    for (const device of group) {
      if (labels.has(device.deviceId)) {
        continue;
      }
      const plain = device.displayName?.trim() ?? "";
      let n = 2;
      while (claimed.has(deviceNameKey(numberedDeviceName(plain, n, maxChars)))) {
        n += 1;
      }
      const label = numberedDeviceName(plain, n, maxChars);
      claimed.add(deviceNameKey(label));
      labels.set(device.deviceId, label);
    }
  }

  const renames: PairedDeviceRename[] = [];
  for (const device of devices) {
    if (!labels.has(device.deviceId)) {
      continue;
    }
    const label = labels.get(device.deviceId);
    const labelNumbered = label === undefined ? undefined : true;
    if (device.label === label && device.labelNumbered === labelNumbered) {
      continue;
    }
    renames.push({
      deviceId: device.deviceId,
      from: resolveShownDeviceName(device) ?? device.deviceId,
      to: label ?? device.displayName?.trim() ?? device.deviceId,
      ...(label === undefined ? {} : { label, labelNumbered: true }),
    });
  }
  return renames;
}
