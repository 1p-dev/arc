import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { revokeOrdinaryHarnessComputerConsentForComputer } from "../agents/agent-harness/ordinary-computer-consent.js";
import { normalizePlatformId } from "../gateway/node-command-policy.js";
import { normalizeDeviceAuthScopes } from "../shared/device-auth.js";
import {
  DEVICE_LABEL_MAX_CHARS,
  deviceNameKey,
  deviceNameTakenBy,
  resolveShownDeviceName,
  uniqueDeviceLabel,
} from "../shared/device-name.js";
import { resolveMissingRequestedScope, roleScopesAllow } from "../shared/operator-scope-compat.js";
import { recordDeviceAccessEnded } from "./device-access-marks.js";
import { deriveDeviceIdFromPublicKey, normalizeDevicePublicKeyBase64Url } from "./device-identity.js";
import { bumpDevicePairingEpoch } from "./device-pairing-cache-epoch.js";
import {
  normalizeDeviceSignInMethod,
  normalizeDeviceSurface,
  resolveApprovedDeviceSignInMethod,
  resolveReconnectDeviceSurface,
  type DeviceSignInMethod,
  type DeviceSurface,
} from "./device-sign-in-method.js";
import { writeTextFileAtomicSync } from "./json-file.js";
import {
  compareDevicesInUse,
  deviceGivingNameTo,
  isDeviceNameGivenByHand,
  isDeviceNameMovable,
  type PairedDeviceRename,
  planDeviceNamesInUse,
} from "./paired-device-names.js";
import {
  createAsyncLock,
  pruneExpiredPending,
  readJsonFileStrict,
  resolvePairingPaths,
  writeJsonAtomic,
} from "./pairing-files.js";
import { rejectPendingPairingRequest } from "./pairing-pending.js";
import { generatePairingToken, verifyPairingToken } from "./pairing-token.js";
import { removePushRegistrationsForDevices } from "./push-registrations.js";

export type DevicePairingPendingRequest = {
  requestId: string;
  deviceId: string;
  publicKey: string;
  displayName?: string;
  platform?: string;
  deviceFamily?: string;
  /** The machine in one phrase, as the connect frame claimed it. See `PairedDevice.hardware`. */
  hardware?: string;
  /** Which physical machine asked, hashed. See `PairedDevice.machineId`. */
  machineId?: string;
  /**
   * Already-paired devices that look like the SAME physical machine as this
   * request: their `deviceId`s, for every paired record carrying this request's
   * `machineId` under a different key.
   *
   * The duplicate this answers is routine. A clean reinstall or a credential
   * wipe gives a companion a fresh keypair, and the same PC joins the list a
   * second time: two rows called `WORKSTATION1` with nothing on screen to say
   * they are one computer (mai, 2026-09-11). This says it.
   *
   * Computed by the store when the request is created or refreshed, never sent
   * by the device -- a claim of the form "I am also that device" would be worth
   * exactly what the claimer is worth. Absent when nothing matches.
   *
   * ADVISORY. Approving such a request today pairs a second device and leaves
   * the first alone; replacing the old pairing is the next step, and is not
   * built yet. Nothing here retires, gates or auto-approves anything.
   */
  sameMachineAs?: string[];
  clientId?: string;
  clientMode?: string;
  /** Last reported client version, normalized and bounded; descriptive only. */
  clientVersion?: string;
  /** Server-derived node surface (`"browser"` or `"computer"`), descriptive only. */
  surface?: DeviceSurface;
  role?: string;
  roles?: string[];
  scopes?: string[];
  remoteIp?: string;
  silent?: boolean;
  isRepair?: boolean;
  ts: number;
};

export type DeviceAuthToken = {
  token: string;
  role: string;
  scopes: string[];
  createdAtMs: number;
  rotatedAtMs?: number;
  revokedAtMs?: number;
  lastUsedAtMs?: number;
};

export type DeviceAuthTokenSummary = {
  role: string;
  scopes: string[];
  createdAtMs: number;
  rotatedAtMs?: number;
  revokedAtMs?: number;
  lastUsedAtMs?: number;
};

export type RotateDeviceTokenDenyReason =
  | "unknown-device-or-role"
  | "device-revoked"
  | "missing-approved-scope-baseline"
  | "scope-outside-approved-baseline";

export type RotateDeviceTokenResult =
  | { ok: true; entry: DeviceAuthToken }
  | { ok: false; reason: RotateDeviceTokenDenyReason };

export type PairedDevice = {
  deviceId: string;
  publicKey: string;
  displayName?: string;
  platform?: string;
  deviceFamily?: string;
  /**
   * The machine itself, in one phrase: `MacBook Air (Mac15,12), Apple M3, 16 GB`.
   *
   * Stored so an OFFLINE computer can still say what it is. `displayName` is
   * what somebody called it and `platform` is the operating system; neither
   * answers "what machine is that", which is what an agent needs before it
   * suggests running anything heavy on it (operator ruling 2026-09-11).
   *
   * Descriptive only. It is not signed into the device-auth payload and not
   * pinned across reconnects like `platform` and `deviceFamily` are, so a RAM
   * upgrade does not read as a metadata upgrade and force a repair pairing.
   * A reconnect that reports none leaves the stored phrase alone.
   */
  hardware?: string;
  /**
   * Which physical machine this device runs on, hashed: 64 lowercase hex
   * characters, SHA-256 of a fixed prefix and the platform's own machine
   * identifier. The companion computes it; the runtime never sees the raw
   * identifier and cannot recover it from this.
   *
   * Stored because the keypair does not survive what the machine does. A clean
   * reinstall or a credential wipe mints a fresh identity, so one PC appears
   * twice in the paired list and only the operator's memory connects the rows
   * (mai, 2026-09-11). This is the field that connects them.
   *
   * Descriptive and advisory, exactly like `hardware`: not signed into the
   * device-auth payload, not pinned across reconnects, and nothing routes,
   * gates, authorizes or auto-approves on it. A reconnect that reports none
   * leaves the stored value alone.
   */
  machineId?: string;
  /**
   * What this device is called here, when that is not the machine's own name.
   *
   * `displayName` is the machine's own answer -- the hostname a companion
   * reports, which is `WORKSTATION1` on two different PCs and `MacBook Air` on
   * half the Macs in the world, or `Brave on Windows` on every Brave the
   * extension pairs. The label wins everywhere a name is shown to a person or to
   * the agent, and it is what `node` resolves (operator ruling 2026-09-12). It
   * is the operator's own name for the device, or the numbered one this store
   * gave a device whose name another paired device already showed
   * (`Brave on Windows (2)`, operator ruling 2026-11-17), so no two paired
   * devices show the same name. Which of them keeps the plain name is
   * `paired-device-names.ts`'s rule (operator ruling 2026-11-18); two names
   * given by hand under an older build stand even where they clash.
   *
   * One to `DEVICE_LABEL_MAX_CHARS` characters after trimming. Absent rather
   * than empty: clearing the label restores the machine's own name, numbered
   * when another device shows it.
   */
  label?: string;
  /**
   * The label is the machine's own name with a number this store gave it, not
   * a name the operator chose. It follows the machine's name: when the device
   * reports a new one (a person renaming their browser in the extension), the
   * number is worked out again from that, where an operator's label would
   * stand. Absent for an operator's label and for no label.
   */
  labelNumbered?: boolean;
  clientId?: string;
  clientMode?: string;
  /**
   * Last-connected client version, kept after the device disconnects.
   * Normalized and capped to 64 visible characters; descriptive only.
   */
  clientVersion?: string;
  /**
   * Server-derived surface for a paired node (`"browser"` or `"computer"`),
   * kept after the device disconnects.
   */
  surface?: DeviceSurface;
  role?: string;
  roles?: string[];
  scopes?: string[];
  approvedScopes?: string[];
  remoteIp?: string;
  tokens?: Record<string, DeviceAuthToken>;
  createdAtMs: number;
  approvedAtMs: number;
  /**
   * When this device last completed a connect handshake.
   *
   * Written on every successful connect, so an offline computer can still say
   * when it was last here. `approvedAtMs` answers a different question -- when
   * somebody said yes -- and a device paired in May and used yesterday reads as
   * ancient through it.
   */
  lastConnectedAtMs?: number;
  /**
   * When this device's socket last closed, as this gateway watched it happen.
   *
   * Absent for a device that has not dropped since the gateway started, and for
   * one that has never connected at all. A reconnecting computer's superseded
   * socket closes after its new one opened, so this can briefly name a moment
   * during which the device was in fact connected; `connected` is read live from
   * the connection table and is the field that decides whether a device is here
   * now.
   */
  lastDisconnectedAtMs?: number;
  /**
   * The device signed in to the Player One platform and reaches this instance with instance tokens
   * (`gateway/platform-token.ts`): its id on the platform's auth server and the person (`sub`). The connect handshake
   * sets it (`platform-device-binding.ts`, which keeps one record per platform device). While it is here a hosted
   * gateway takes nothing but an instance token from this device, so ending the device on the platform ends it here
   * too, and revoking this record denylists the platform device as well as the key (`platformDeviceRevocationId`).
   */
  platformSignIn?: PlatformSignInBinding;
  /**
   * Who signed in on this device last, by user id: the person its bootstrap token was minted for. While a record names
   * nobody, the browser session bound to the device fills it in at connect, and never replaces a name: a login request
   * says which device it is for, and nothing proves it. It outlives the 24-hour session, so ending a person's sign-in reaches the devices
   * whose session has run out (`gateway/device-access-endings.ts`). Absent for a device nobody signed in on (a setup
   * code, an approval by hand) and for one that has not connected since this was recorded. It grants nothing.
   */
  signedInUserId?: string;
  /**
   * How this device signed in, recorded server-side from the pairing or
   * credential path (`device-sign-in-method.ts`). Preserved across metadata
   * upgrades and ordinary device-token reconnects; updated when the device
   * re-authenticates with a fresh bootstrap or platform token.
   */
  signInMethod?: DeviceSignInMethod;
};

export type PlatformSignInBinding = { deviceId: string; subject: string };

/** Told a record as it was (undefined for a new one) and as it will be, under the store's lock, before it is saved. */
export type OnRecordWrite = (was: PairedDevice | undefined, now: PairedDevice) => void;

/**
 * The denylist entry for a device on the platform. It sits in `devices/revoked.json` beside Arc's own device ids,
 * which are 64 hex characters and so never begin with this prefix.
 *
 * Like a key's entry it stays for good, and nothing on the Devices page clears it. The way back is a new platform
 * device, not this one: the auth server makes a new device, with a new `device_id`, for every sign-in to the platform,
 * so the person signs out of Player One in the app and in again, and the phone connects as a device this instance has
 * not revoked. Only removing the entry from `devices/revoked.json` while the gateway is stopped lets this `device_id`
 * in again.
 */
export function platformDeviceRevocationId(platformDeviceId: string): string {
  return `platform:${platformDeviceId.trim()}`;
}

/** Every denylist entry a revocation of this record adds: the key, and the platform device it is bound to. */
function revocationIdsFor(deviceId: string, device: PairedDevice | undefined): string[] {
  const ids = [normalizeDeviceId(deviceId)];
  if (device?.platformSignIn?.deviceId) {
    ids.push(platformDeviceRevocationId(device.platformSignIn.deviceId));
  }
  return ids;
}

function isDeviceRevokedInState(state: DevicePairingStateFile, deviceId: string, device?: PairedDevice): boolean {
  return revocationIdsFor(deviceId, device).some((id) => Boolean(id) && state.revokedDeviceIds.has(id));
}

/**
 * How long a paired device may go unseen before the list calls it stale.
 *
 * One number, exported, because three surfaces have to agree about it: the
 * `stale` flag on `device.pair.list`, the sweep behind `device.pair.forgetStale`
 * and whatever the Devices page tells the operator it is about to forget. A
 * fortnight is the operator's figure (2026-09-12): long enough that a holiday
 * does not retire a working computer, short enough that a reinstall's dead row
 * does not sit there for a season.
 */
export const STALE_AFTER_DAYS = 14;

const STALE_AFTER_MS = STALE_AFTER_DAYS * 24 * 60 * 60 * 1000;

export { DEVICE_LABEL_MAX_CHARS };

export type NormalizeDeviceLabelResult = { ok: true; label?: string } | { ok: false; reason: string };

/**
 * The device as it must be stored so that no other paired device shows its
 * name (operator ruling 2026-11-17).
 *
 * A name already its own is kept, which is what makes a name stable: a device
 * is numbered only when it would clash, and forgetting the device whose name it
 * would have clashed with renumbers nothing. A numbered name is worked out
 * again only when the machine's own name changed since `previousDisplayName`,
 * so a person who renames their browser is shown under the new name.
 */
function withUniqueName(
  device: PairedDevice,
  previousDisplayName: string | undefined,
  others: readonly PairedDevice[],
): PairedDevice {
  const base =
    device.labelNumbered && previousDisplayName !== device.displayName
      ? { ...device, label: undefined, labelNumbered: undefined }
      : device;
  const label = uniqueDeviceLabel(base, others, DEVICE_LABEL_MAX_CHARS);
  return label === base.label ? base : { ...base, label, labelNumbered: numbersMachineName(base) };
}

/**
 * Whether a number given to this device's shown name numbers the machine's own
 * name, and so follows it. A number given to an operator's label ("Kitchen (2)")
 * is still their name, and stands as theirs did.
 */
function numbersMachineName(device: PairedDevice): true | undefined {
  return device.label && !device.labelNumbered ? undefined : true;
}

/**
 * The device under its machine's own name, when it may have that name now: no
 * other device shows it, or the one showing it gives way (`deviceGivingNameTo`)
 * and is numbered here, in `state`. Undefined when the name stays where it is.
 *
 * For a device pairing now and one connecting now, because the device in use
 * keeps the plain name (operator ruling 2026-11-18).
 */
function withPlainNameIfFree(
  state: DevicePairingStateFile,
  device: PairedDevice,
  connectedDeviceIds: ReadonlySet<string> | undefined,
): PairedDevice | undefined {
  const plain: PairedDevice = { ...device, label: undefined, labelNumbered: undefined };
  const others = Object.values(state.pairedByDeviceId).filter((other) => other.deviceId !== device.deviceId);
  const now = Date.now();
  const holder = deviceGivingNameTo(plain, others, {
    connectedDeviceIds,
    isStale: (candidate) => isPairedDeviceStale({ device: candidate, connected: false, now }),
  });
  if (holder) {
    const unnamed: PairedDevice = { ...holder, label: undefined, labelNumbered: undefined };
    const rest = others.filter((other) => other.deviceId !== holder.deviceId);
    const label = uniqueDeviceLabel(unnamed, [...rest, plain], DEVICE_LABEL_MAX_CHARS);
    state.pairedByDeviceId[holder.deviceId] = label ? { ...unnamed, label, labelNumbered: true } : unnamed;
    return plain;
  }
  const name = plain.displayName?.trim();
  return name && !deviceNameTakenBy(name, others, device.deviceId) ? plain : undefined;
}

/**
 * Read an operator-supplied label, or say why it is not one.
 *
 * Empty and whitespace mean "clear it", which is a valid instruction rather
 * than a rejected one: the machine's own name comes back. Inner runs of
 * whitespace collapse, because a label is a name on a row and a tab in it would
 * render as a gap nobody typed.
 */
export function normalizeDeviceLabel(input: unknown): NormalizeDeviceLabelResult {
  if (input === undefined || input === null) {
    return { ok: true, label: undefined };
  }
  if (typeof input !== "string") {
    return { ok: false, reason: "label must be a string" };
  }
  const collapsed = input.replace(/\s+/g, " ").trim();
  if (!collapsed) {
    return { ok: true, label: undefined };
  }
  if (collapsed.length > DEVICE_LABEL_MAX_CHARS) {
    return { ok: false, reason: `label must be 1 to ${DEVICE_LABEL_MAX_CHARS} characters` };
  }
  return { ok: true, label: collapsed };
}

/**
 * Has this computer been away long enough to be worth forgetting?
 *
 * Connected is never stale, whatever the stamps say. Otherwise the question is
 * how long it has been: since it last connected, or -- for a device that has
 * never managed a connection at all -- since it was paired, which is the
 * abandoned half-finished pairing this is meant to catch. The boundary is
 * inclusive of "exactly the window ago" being still fresh, so a device seen
 * precisely `STALE_AFTER_DAYS` ago survives a sweep run at that instant.
 */
export function isPairedDeviceStale(params: {
  device: Pick<PairedDevice, "lastConnectedAtMs" | "createdAtMs">;
  connected: boolean;
  now?: number;
}): boolean {
  if (params.connected) {
    return false;
  }
  const now = params.now ?? Date.now();
  const since =
    typeof params.device.lastConnectedAtMs === "number" ? params.device.lastConnectedAtMs : params.device.createdAtMs;
  if (typeof since !== "number" || !Number.isFinite(since)) {
    return false;
  }
  return now - since > STALE_AFTER_MS;
}

export type DevicePairingList = {
  pending: DevicePairingPendingRequest[];
  paired: PairedDevice[];
};

export type ReconcileReservedDevicePairingResult = {
  device: PairedDevice;
  created: boolean;
  changed: boolean;
  revocationCleared: boolean;
  pendingRequestsCleared: number;
};

export type ApproveDevicePairingResult =
  | {
      status: "approved";
      requestId: string;
      device: PairedDevice;
      /**
       * The paired devices this approval retired: the same physical machine's
       * dead keys, revoked and removed. Empty when the request named none, or
       * when the caller asked for `replace: false`.
       */
      replaced: string[];
    }
  | { status: "forbidden"; missingScope: string }
  | null;

type ApprovedDevicePairingResult = Extract<NonNullable<ApproveDevicePairingResult>, { status: "approved" }>;

type DevicePairingStateFile = {
  pendingById: Record<string, DevicePairingPendingRequest>;
  pairedByDeviceId: Record<string, PairedDevice>;
  // [patch:g1] deviceIds an operator has revoked/removed. The bootstrap
  // auto-approve path (runtime message-handler) refuses these so a revoked
  // device cannot silently re-pair; the browser must re-login with a fresh
  // device identity. Serialised as a string[] in devices/revoked.json.
  revokedDeviceIds: Set<string>;
};

const PENDING_TTL_MS = 5 * 60 * 1000;
const OPERATOR_ROLE = "operator";
const OPERATOR_SCOPE_PREFIX = "operator.";
const EMPTY_APPROVED_SCOPE_BASELINE: readonly string[] = [];

const withLock = createAsyncLock();
let platformDeviceTokensUnretired = false;
export const arePlatformDeviceTokensUnretired = (): boolean => platformDeviceTokensUnretired;
export function setPlatformDeviceTokensUnretired(unretired: boolean): void {
  if (platformDeviceTokensUnretired !== unretired) {
    platformDeviceTokensUnretired = unretired;
    bumpDevicePairingEpoch();
  }
}

async function loadState(baseDir?: string): Promise<DevicePairingStateFile> {
  const { pendingPath, pairedPath, revokedPath } = resolvePairingPaths(baseDir, "devices");
  const [pending, paired, revoked] = await Promise.all([
    readJsonFileStrict<Record<string, DevicePairingPendingRequest>>(pendingPath),
    readJsonFileStrict<Record<string, PairedDevice>>(pairedPath),
    readJsonFileStrict<string[]>(revokedPath),
  ]);
  const state: DevicePairingStateFile = {
    pendingById: pending ?? {},
    pairedByDeviceId: paired ?? {},
    revokedDeviceIds: new Set(Array.isArray(revoked) ? revoked : []),
  };
  pruneExpiredPending(state.pendingById, Date.now(), PENDING_TTL_MS);
  return state;
}

async function persistState(state: DevicePairingStateFile, baseDir?: string) {
  const { pendingPath, pairedPath, revokedPath } = resolvePairingPaths(baseDir, "devices");
  await Promise.all([
    writeJsonAtomic(pendingPath, state.pendingById),
    writeJsonAtomic(pairedPath, state.pairedByDeviceId),
    writeJsonAtomic(revokedPath, [...state.revokedDeviceIds]),
  ]);
  bumpDevicePairingEpoch();
}

function normalizeDeviceId(deviceId: string) {
  return deviceId.trim();
}

function normalizeRole(role: string | undefined): string | null {
  const trimmed = role?.trim();
  return trimmed ? trimmed : null;
}

function mergeRoles(...items: Array<string | string[] | undefined>): string[] | undefined {
  const roles = new Set<string>();
  for (const item of items) {
    if (!item) {
      continue;
    }
    if (Array.isArray(item)) {
      for (const role of item) {
        const trimmed = role.trim();
        if (trimmed) {
          roles.add(trimmed);
        }
      }
    } else {
      const trimmed = item.trim();
      if (trimmed) {
        roles.add(trimmed);
      }
    }
  }
  if (roles.size === 0) {
    return undefined;
  }
  return [...roles];
}

function mergeScopes(...items: Array<string[] | undefined>): string[] | undefined {
  const scopes = new Set<string>();
  for (const item of items) {
    if (!item) {
      continue;
    }
    for (const scope of item) {
      const trimmed = scope.trim();
      if (trimmed) {
        scopes.add(trimmed);
      }
    }
  }
  if (scopes.size === 0) {
    return undefined;
  }
  return [...scopes];
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const rightSet = new Set(right);
  for (const value of left) {
    if (!rightSet.has(value)) {
      return false;
    }
  }
  return true;
}

function resolveRequestedRoles(input: { role?: string; roles?: string[] }): string[] {
  return mergeRoles(input.roles, input.role) ?? [];
}

function resolveRequestedScopes(input: { scopes?: string[] }): string[] {
  return normalizeDeviceAuthScopes(input.scopes);
}

/**
 * What a connecting device may claim about itself.
 *
 * `sameMachineAs` is omitted on purpose: it is the store's own reading of the
 * paired list, not something a caller gets to assert.
 */
export type DevicePairingRequestInput = Omit<
  DevicePairingPendingRequest,
  "requestId" | "ts" | "isRepair" | "sameMachineAs"
>;

/**
 * Which already-paired devices are this same physical machine?
 *
 * A match is a paired record with the same `machineId` under a DIFFERENT
 * identity -- another public key, another device id. Same key or same device id
 * is this device re-pairing itself, which is a repair and not a duplicate, and
 * saying "same machine as yourself" would be noise on every reconnect.
 *
 * Pure and read-only. The caller decides what to do with the answer, and today
 * the only thing anybody does with it is show it to the operator.
 */
export function findPairedDevicesByMachineId(params: {
  paired: Iterable<PairedDevice>;
  machineId?: string;
  excludePublicKey?: string;
  excludeDeviceId?: string;
}): PairedDevice[] {
  if (!params.machineId) {
    return [];
  }
  const excludeDeviceId = params.excludeDeviceId ? normalizeDeviceId(params.excludeDeviceId) : undefined;
  const matches: PairedDevice[] = [];
  for (const device of params.paired) {
    if (device.machineId !== params.machineId) {
      continue;
    }
    if (params.excludePublicKey && device.publicKey === params.excludePublicKey) {
      continue;
    }
    if (excludeDeviceId && normalizeDeviceId(device.deviceId) === excludeDeviceId) {
      continue;
    }
    matches.push(device);
  }
  return matches;
}

/**
 * The advisory a pending request carries: the device ids of the same machine.
 *
 * Recomputed every time a request is written, because the paired list moves
 * under a request that sits there for its five minutes. Empty stays absent
 * rather than becoming `[]`, so the ordinary request is unchanged on disk and
 * a reader can test the field itself.
 */
function withSameMachineAdvisory(
  state: DevicePairingStateFile,
  request: DevicePairingPendingRequest,
): DevicePairingPendingRequest {
  const matches = findPairedDevicesByMachineId({
    paired: Object.values(state.pairedByDeviceId),
    machineId: request.machineId,
    excludePublicKey: request.publicKey,
    excludeDeviceId: request.deviceId,
  });
  // Assigned either way: a refreshed request whose match has since been removed
  // has to lose the advisory, not keep yesterday's.
  return { ...request, sameMachineAs: matches.length > 0 ? matches.map((device) => device.deviceId) : undefined };
}

function samePendingApprovalSnapshot(
  existing: DevicePairingPendingRequest,
  incoming: DevicePairingRequestInput,
): boolean {
  if (existing.publicKey !== incoming.publicKey) {
    return false;
  }
  if (normalizeRole(existing.role) !== normalizeRole(incoming.role)) {
    return false;
  }
  if (
    !sameStringSet(resolveRequestedRoles(existing), resolveRequestedRoles(incoming)) ||
    !sameStringSet(resolveRequestedScopes(existing), resolveRequestedScopes(incoming))
  ) {
    return false;
  }
  return true;
}

function refreshPendingDevicePairingRequest(
  existing: DevicePairingPendingRequest,
  incoming: DevicePairingRequestInput,
  isRepair: boolean,
): DevicePairingPendingRequest {
  return {
    ...existing,
    publicKey: incoming.publicKey,
    displayName: incoming.displayName ?? existing.displayName,
    platform: incoming.platform ?? existing.platform,
    deviceFamily: incoming.deviceFamily ?? existing.deviceFamily,
    hardware: incoming.hardware ?? existing.hardware,
    machineId: incoming.machineId ?? existing.machineId,
    clientId: incoming.clientId ?? existing.clientId,
    clientMode: incoming.clientMode ?? existing.clientMode,
    clientVersion: incoming.clientVersion ?? existing.clientVersion,
    surface: incoming.surface ?? existing.surface,
    remoteIp: incoming.remoteIp ?? existing.remoteIp,
    // If either request is interactive, keep the pending request visible for approval.
    silent: Boolean(existing.silent && incoming.silent),
    isRepair: existing.isRepair || isRepair,
    ts: Date.now(),
  };
}

function resolveSupersededPendingSilent(params: {
  existing: readonly DevicePairingPendingRequest[];
  incomingSilent: boolean | undefined;
}): boolean {
  return Boolean(params.incomingSilent && params.existing.every((pending) => pending.silent === true));
}

function buildPendingDevicePairingRequest(params: {
  requestId?: string;
  deviceId: string;
  isRepair: boolean;
  req: DevicePairingRequestInput;
}): DevicePairingPendingRequest {
  const role = normalizeRole(params.req.role) ?? undefined;
  return {
    requestId: params.requestId ?? randomUUID(),
    deviceId: params.deviceId,
    publicKey: params.req.publicKey,
    displayName: params.req.displayName,
    platform: params.req.platform,
    deviceFamily: params.req.deviceFamily,
    hardware: params.req.hardware,
    machineId: params.req.machineId,
    clientId: params.req.clientId,
    clientMode: params.req.clientMode,
    clientVersion: params.req.clientVersion,
    surface: params.req.surface,
    role,
    roles: mergeRoles(params.req.roles, role),
    scopes: mergeScopes(params.req.scopes),
    remoteIp: params.req.remoteIp,
    silent: params.req.silent,
    isRepair: params.isRepair,
    ts: Date.now(),
  };
}

function resolvePendingApprovalRole(pending: DevicePairingPendingRequest): string | null {
  const role = normalizeRole(pending.role);
  if (role) {
    return role;
  }
  if (!Array.isArray(pending.roles)) {
    return null;
  }
  for (const candidate of pending.roles) {
    const normalized = normalizeRole(candidate);
    if (normalized) {
      return normalized;
    }
  }
  return null;
}

function newToken() {
  return generatePairingToken();
}

function getPairedDeviceFromState(state: DevicePairingStateFile, deviceId: string): PairedDevice | null {
  return state.pairedByDeviceId[normalizeDeviceId(deviceId)] ?? null;
}

function cloneDeviceTokens(device: PairedDevice): Record<string, DeviceAuthToken> {
  return device.tokens ? { ...device.tokens } : {};
}

function buildDeviceAuthToken(params: {
  role: string;
  scopes: string[];
  existing?: DeviceAuthToken;
  now: number;
  rotatedAtMs?: number;
}): DeviceAuthToken {
  return {
    token: newToken(),
    role: params.role,
    scopes: params.scopes,
    createdAtMs: params.existing?.createdAtMs ?? params.now,
    rotatedAtMs: params.rotatedAtMs,
    revokedAtMs: undefined,
    lastUsedAtMs: params.existing?.lastUsedAtMs,
  };
}

function resolveApprovedDeviceScopeBaseline(device: PairedDevice): string[] | null {
  const baseline = device.approvedScopes ?? device.scopes;
  if (!Array.isArray(baseline)) {
    return null;
  }
  return normalizeDeviceAuthScopes(baseline);
}

/**
 * A role whose approved scope set is legitimately empty, so a paired record
 * carrying no scope baseline at all is normal rather than damaged.
 *
 * A node pairs with no scopes (`PAIRING_SETUP_BOOTSTRAP_PROFILE`), and
 * `mergeScopes` collapses an empty list to `undefined`, so `approveDevicePairing`
 * stores neither `scopes` nor `approvedScopes` on the record. An operator always
 * pairs with at least one `operator.*` scope, so an absent baseline there means a
 * truncated or tampered record and keeps failing closed.
 */
function roleAllowsAbsentApprovedScopeBaseline(role: string): boolean {
  return role.trim() !== OPERATOR_ROLE;
}

function scopesWithinApprovedDeviceBaseline(params: {
  role: string;
  scopes: readonly string[];
  approvedScopes: readonly string[] | null;
}): boolean {
  // An absent baseline reads as an empty baseline only for a role that pairs
  // without scopes; that is not a free pass, because `roleScopesAllow` refuses
  // every non-empty request against an empty allow-list. So a node whose record
  // holds no scopes can carry a zero-scope token and nothing more, while any
  // scope-bearing request on such a record is still refused.
  const baseline =
    params.approvedScopes ??
    (roleAllowsAbsentApprovedScopeBaseline(params.role) ? EMPTY_APPROVED_SCOPE_BASELINE : null);
  if (!baseline) {
    return false;
  }
  return roleScopesAllow({
    role: params.role,
    requestedScopes: params.scopes,
    allowedScopes: baseline,
  });
}

/**
 * Reconcile a runtime-owned device identity without opening an auto-pair path
 * for user devices. The caller must supply a device ID that matches the public
 * key; only runtime startup calls this with its private on-disk identity.
 */
export async function reconcileReservedDevicePairing(params: {
  deviceId: string;
  publicKey: string;
  displayName: string;
  clientId: string;
  clientMode: string;
  role: string;
  scopes: string[];
  cachedToken?: string;
  baseDir?: string;
}): Promise<ReconcileReservedDevicePairingResult> {
  const deviceId = normalizeDeviceId(params.deviceId);
  const publicKey = normalizeDevicePublicKeyBase64Url(params.publicKey);
  if (!deviceId || !publicKey || deriveDeviceIdFromPublicKey(publicKey) !== deviceId) {
    throw new Error("reserved device identity does not match its public key");
  }
  const displayName = params.displayName.trim();
  const clientId = params.clientId.trim();
  const clientMode = params.clientMode.trim();
  const role = normalizeRole(params.role);
  const requiredScopes = normalizeDeviceAuthScopes(params.scopes);
  if (!displayName || !clientId || !clientMode || !role || requiredScopes.length === 0) {
    throw new Error("reserved device pairing metadata is incomplete");
  }

  return await withLock(async () => {
    const state = await loadState(params.baseDir);
    const existing = state.pairedByDeviceId[deviceId];
    const now = Date.now();
    const tokens = existing?.tokens ? { ...existing.tokens } : {}; // secret-scan-ok -- pairing token map
    const existingToken = tokens[role]; // secret-scan-ok -- existing stored credential
    const cachedToken = params.cachedToken?.trim(); // secret-scan-ok -- local cached credential
    const tokenScopes = normalizeDeviceAuthScopes([...(existingToken?.scopes ?? []), ...requiredScopes]);
    tokens[role] = {
      ...existingToken,
      token: existingToken?.token?.trim() || cachedToken || newToken(), // secret-scan-ok -- generated or existing credential
      role,
      scopes: tokenScopes,
      createdAtMs: existingToken?.createdAtMs ?? now,
      revokedAtMs: undefined,
    };

    const scopes = normalizeDeviceAuthScopes([...(existing?.scopes ?? []), ...requiredScopes]);
    const approvedScopes = normalizeDeviceAuthScopes([
      ...(existing?.approvedScopes ?? existing?.scopes ?? []),
      ...requiredScopes,
    ]);
    const device: PairedDevice = {
      ...existing,
      deviceId,
      publicKey,
      displayName,
      // This identity is shared by several internal callers. Their host
      // metadata is diagnostic, not part of the identity's approval boundary.
      platform: undefined,
      deviceFamily: undefined,
      hardware: undefined,
      machineId: undefined,
      clientVersion: undefined,
      surface: undefined,
      signInMethod: undefined,
      clientId,
      clientMode,
      role,
      roles: mergeRoles(existing?.roles, existing?.role, role),
      scopes,
      approvedScopes,
      tokens,
      createdAtMs: existing?.createdAtMs ?? now,
      approvedAtMs: existing?.approvedAtMs ?? now,
    };

    let pendingRequestsCleared = 0;
    for (const [requestId, pending] of Object.entries(state.pendingById)) {
      if (normalizeDeviceId(pending.deviceId) === deviceId) {
        delete state.pendingById[requestId];
        pendingRequestsCleared += 1;
      }
    }
    const revocationCleared = state.revokedDeviceIds.delete(deviceId);
    const recordChanged = JSON.stringify(existing ?? null) !== JSON.stringify(device);
    const changed = recordChanged || revocationCleared || pendingRequestsCleared > 0;
    if (changed) {
      state.pairedByDeviceId[deviceId] = device;
      await persistState(state, params.baseDir);
    }
    return {
      device,
      created: !existing,
      changed,
      revocationCleared,
      pendingRequestsCleared,
    };
  });
}

export async function listDevicePairing(baseDir?: string): Promise<DevicePairingList> {
  const state = await loadState(baseDir);
  const pending = Object.values(state.pendingById).toSorted((a, b) => b.ts - a.ts);
  const paired = Object.values(state.pairedByDeviceId).toSorted((a, b) => b.approvedAtMs - a.approvedAtMs);
  return { pending, paired };
}

export async function getPairedDevice(deviceId: string, baseDir?: string): Promise<PairedDevice | null> {
  const state = await loadState(baseDir);
  return state.pairedByDeviceId[normalizeDeviceId(deviceId)] ?? null;
}

export async function getPendingDevicePairing(
  requestId: string,
  baseDir?: string,
): Promise<DevicePairingPendingRequest | null> {
  const state = await loadState(baseDir);
  return state.pendingById[requestId] ?? null;
}

export async function requestDevicePairing(
  req: DevicePairingRequestInput,
  baseDir?: string,
): Promise<{
  status: "pending";
  request: DevicePairingPendingRequest;
  created: boolean;
}> {
  return await withLock(async () => {
    const state = await loadState(baseDir);
    const deviceId = normalizeDeviceId(req.deviceId);
    if (!deviceId) {
      throw new Error("deviceId required");
    }
    const isRepair = Boolean(state.pairedByDeviceId[deviceId]);
    const pendingForDevice = Object.values(state.pendingById)
      .filter((pending) => pending.deviceId === deviceId)
      .toSorted((left, right) => right.ts - left.ts);
    const latestPending = pendingForDevice[0];
    if (latestPending && pendingForDevice.length === 1) {
      if (samePendingApprovalSnapshot(latestPending, req)) {
        const refreshed = withSameMachineAdvisory(
          state,
          refreshPendingDevicePairingRequest(latestPending, req, isRepair),
        );
        state.pendingById[latestPending.requestId] = refreshed;
        await persistState(state, baseDir);
        return { status: "pending" as const, request: refreshed, created: false };
      }
    }
    if (pendingForDevice.length > 0) {
      const mergedRoles = mergeRoles(
        ...pendingForDevice.flatMap((pending) => [pending.roles, pending.role]),
        req.roles,
        req.role,
      );
      const mergedScopes = mergeScopes(...pendingForDevice.map((pending) => pending.scopes), req.scopes);
      for (const pending of pendingForDevice) {
        delete state.pendingById[pending.requestId];
      }
      const superseded = withSameMachineAdvisory(
        state,
        buildPendingDevicePairingRequest({
          deviceId,
          isRepair,
          req: {
            ...req,
            role: normalizeRole(req.role) ?? latestPending?.role,
            roles: mergedRoles,
            scopes: mergedScopes,
            // Preserve interactive visibility when superseding pending requests:
            // if any previous pending request was interactive, keep this one interactive.
            silent: resolveSupersededPendingSilent({
              existing: pendingForDevice,
              incomingSilent: req.silent,
            }),
          },
        }),
      );
      state.pendingById[superseded.requestId] = superseded;
      await persistState(state, baseDir);
      return { status: "pending" as const, request: superseded, created: true };
    }

    const request = withSameMachineAdvisory(
      state,
      buildPendingDevicePairingRequest({
        deviceId,
        isRepair,
        req,
      }),
    );
    state.pendingById[request.requestId] = request;
    await persistState(state, baseDir);
    return { status: "pending" as const, request, created: true };
  });
}

/**
 * What an approval may be told to do beyond approving.
 *
 * `replace` defaults to TRUE, and applies only to a request the store itself
 * flagged as the same physical machine (`sameMachineAs`). The default is the
 * operator's (2026-09-12): the duplicate rows on the Devices page all came from
 * approving a reinstall next to the install it replaced, and the keys behind
 * the old rows are gone with the disk they were minted on. Pass false to
 * approve without touching them.
 *
 * This changes what an APPROVAL does and nothing else. A machine id never
 * approves anything by itself: an operator still says yes to every request,
 * exactly as before.
 *
 * `connectedDeviceIds` names the devices with a live connection right now, and
 * a replacement leaves their rows alone. A live device with the same machine
 * id is not a reinstall's dead key but a second computer: servers cloned from
 * one image share `/etc/machine-id`, and without this the second clone to sign
 * in would revoke the first (Sidekick plan, decided 2026-11-12). Both the
 * operator's approval and the automatic one pass it; a row whose device is not
 * connected is replaced as before.
 *
 * `forgetReplaced` retires the rows a replacement removes by FORGETTING them
 * instead of denylisting them. The operator's approval keeps the denylist: a
 * person looked at the Devices page and said these keys are dead. The automatic
 * approval has no one looking, and "not connected right now" is also a clone
 * that is rebooting, so burning its device id would lock it out for good
 * (`isDeviceRevoked` refuses it at every later sign-in). Forgotten, it signs in
 * again and pairs afresh.
 */
export type ApproveDevicePairingOptions = {
  /** Told what this approval writes to the device's own record. */
  onWrite?: OnRecordWrite;
  callerScopes?: readonly string[];
  replace?: boolean;
  connectedDeviceIds?: ReadonlySet<string>;
  forgetReplaced?: boolean;
  /** Server-authoritative sign-in provenance for the pairing. */
  signInMethod?: DeviceSignInMethod;
  /**
   * When true, update `signInMethod` on an already-paired record too (used for
   * verified bootstrap-token and platform-token approvals); otherwise repairs
   * and upgrades preserve prior provenance while carrying forward
   * `"extension-address"` or `"unknown"` approver provenance.
   */
  replaceSignInMethod?: boolean;
  /** Approving user id, recorded on the pairing when it does not already name a user. */
  signedInUserId?: string;
};

/**
 * Does the name on a retired row belong to the device that replaces it?
 *
 * Only when both are the same role on the same platform, and never on Linux.
 * A reinstall of a Windows or Mac companion is one computer with a new keypair,
 * so the operator's name for it carries. But a machine id is the device's own
 * claim, so a claim of a different role or platform is not the computer the name
 * was given to, and servers cloned from one image share `/etc/machine-id`: the
 * name of one is not the name of the next, and a Linux server keeps its own,
 * which defaults to its hostname (Sidekick plan, decided 2026-11-12). Platforms
 * are compared as the node command policy reads them, so `win32` and `windows`
 * are one. A device that says nothing about either is compared as saying the
 * same nothing, which is how reinstalls were always treated.
 */
function carriesNameTo(retired: PairedDevice, replacement: PairedDevice): boolean {
  const platform = normalizePlatformId(replacement.platform, replacement.deviceFamily);
  if (platform === "linux") {
    return false;
  }
  // A row's `role` is the last one approved and `roles` every one it holds, so
  // the replacement's role is the same if the row ever held it.
  const rolesHeld = new Set([...(retired.roles ?? []), retired.role].map((role) => normalizeRole(role)));
  return (
    platform === normalizePlatformId(retired.platform, retired.deviceFamily) &&
    rolesHeld.has(normalizeRole(replacement.role))
  );
}

/**
 * Retire the dead keys of the machine that just re-paired.
 *
 * Each target loses its row, its tokens (they live on the row), any pending
 * request it still has open, and, unless `forget` is set, joins the revocation
 * denylist -- `revoke: true`, because these are a computer's OLD keys after a
 * reinstall: nothing can ever legitimately present them again, and a still-open
 * browser holding one must not walk back in. That is the opposite of forgetting,
 * which exists so a LIVING computer can pair again under the identity it still
 * has.
 *
 * The reserved internal identity cannot appear here: it is stored with no
 * machine id at all, so nothing ever matches it as the same machine.
 */
function replaceSameMachineDevices(params: {
  state: DevicePairingStateFile;
  device: PairedDevice;
  targets: readonly string[];
  connectedDeviceIds?: ReadonlySet<string>;
  forget?: boolean;
}): { replaced: string[]; replacedEndingIds: string[]; carried?: PairedDevice } {
  const replaced: string[] = [];
  const replacedEndingIds: string[] = [];
  let carried: PairedDevice | undefined;
  for (const candidate of params.targets) {
    const targetId = normalizeDeviceId(candidate);
    if (!targetId || targetId === normalizeDeviceId(params.device.deviceId)) {
      continue;
    }
    if (params.connectedDeviceIds?.has(targetId)) {
      // Connected right now, so its key is alive: a clone, not a reinstall.
      continue;
    }
    const target = params.state.pairedByDeviceId[targetId];
    if (!target) {
      continue;
    }
    // The name the operator gave the computer belongs to the computer, not to
    // the keypair that died with the reinstall, when it is the same computer.
    // A number the store gave the old row is not a name anybody gave it.
    if (carriesNameTo(target, params.device) && target.label && !target.labelNumbered) {
      carried ??= target;
    }
    delete params.state.pairedByDeviceId[targetId];
    for (const [pendingId, pending] of Object.entries(params.state.pendingById)) {
      if (normalizeDeviceId(pending.deviceId) === targetId) {
        delete params.state.pendingById[pendingId];
      }
    }
    if (!params.forget) {
      for (const id of revocationIdsFor(targetId, target)) {
        params.state.revokedDeviceIds.add(id);
      }
    }
    replacedEndingIds.push(...revocationIdsFor(targetId, target));
    replaced.push(targetId);
  }
  return { replaced, replacedEndingIds, carried };
}

export async function approveDevicePairing(
  requestId: string,
  baseDir?: string,
): Promise<ApprovedDevicePairingResult | null>;
export async function approveDevicePairing(
  requestId: string,
  options: ApproveDevicePairingOptions,
  baseDir?: string,
): Promise<ApproveDevicePairingResult>;
export async function approveDevicePairing(
  requestId: string,
  optionsOrBaseDir?: ApproveDevicePairingOptions | string,
  maybeBaseDir?: string,
): Promise<ApproveDevicePairingResult> {
  const options = typeof optionsOrBaseDir === "string" || optionsOrBaseDir === undefined ? undefined : optionsOrBaseDir;
  const baseDir = typeof optionsOrBaseDir === "string" ? optionsOrBaseDir : maybeBaseDir;
  return await withLock(async () => {
    const state = await loadState(baseDir);
    const pending = state.pendingById[requestId];
    if (!pending) {
      return null;
    }
    if (isDeviceRevokedInState(state, pending.deviceId, state.pairedByDeviceId[pending.deviceId])) {
      delete state.pendingById[requestId];
      await persistState(state, baseDir);
      return null;
    }
    const approvalRole = resolvePendingApprovalRole(pending);
    if (approvalRole && options?.callerScopes) {
      const requestedOperatorScopes = normalizeDeviceAuthScopes(pending.scopes).filter((scope) =>
        scope.startsWith(OPERATOR_SCOPE_PREFIX),
      );
      const missingScope = resolveMissingRequestedScope({
        role: approvalRole,
        requestedScopes: requestedOperatorScopes,
        allowedScopes: options.callerScopes,
      });
      if (missingScope) {
        return { status: "forbidden", missingScope };
      }
    }
    const now = Date.now();
    const existing = state.pairedByDeviceId[pending.deviceId];
    const roles = mergeRoles(existing?.roles, existing?.role, pending.roles, pending.role);
    const approvedScopes = mergeScopes(existing?.approvedScopes ?? existing?.scopes, pending.scopes);
    const tokens = existing?.tokens ? { ...existing.tokens } : {};
    const roleForToken = normalizeRole(pending.role);
    if (roleForToken) {
      const existingToken = tokens[roleForToken];
      const requestedScopes = normalizeDeviceAuthScopes(pending.scopes);
      const nextScopes =
        requestedScopes.length > 0
          ? requestedScopes
          : normalizeDeviceAuthScopes(
              existingToken?.scopes ?? approvedScopes ?? existing?.approvedScopes ?? existing?.scopes,
            );
      const now = Date.now();
      tokens[roleForToken] = {
        token: newToken(),
        role: roleForToken,
        scopes: nextScopes,
        createdAtMs: existingToken?.createdAtMs ?? now,
        rotatedAtMs: existingToken ? now : undefined,
        revokedAtMs: undefined,
        lastUsedAtMs: existingToken?.lastUsedAtMs,
      };
    }
    const resolvedSignInMethod = existing
      ? resolveApprovedDeviceSignInMethod({
          existing: existing.signInMethod,
          incoming: options?.signInMethod,
          replace: options?.replaceSignInMethod,
        })
      : normalizeDeviceSignInMethod(options?.signInMethod);
    const resolvedClientVersion = pending.clientVersion ?? existing?.clientVersion;
    const deviceFamilyChanged =
      existing !== undefined && pending.deviceFamily !== undefined && pending.deviceFamily !== existing.deviceFamily;
    const resolvedSurface = deviceFamilyChanged
      ? (normalizeDeviceSurface(pending.surface) ?? normalizeDeviceSurface(existing?.surface))
      : resolveReconnectDeviceSurface({ existing: existing?.surface, incoming: pending.surface });
    const incomingSignedInUserId =
      typeof options?.signedInUserId === "string" && options.signedInUserId.trim().length > 0
        ? options.signedInUserId.trim()
        : undefined;
    const resolvedSignedInUserId = existing?.signedInUserId ?? incomingSignedInUserId;
    const device: PairedDevice = {
      deviceId: pending.deviceId,
      publicKey: pending.publicKey,
      displayName: pending.displayName,
      platform: pending.platform,
      deviceFamily: pending.deviceFamily,
      // A repair pairing that says nothing about the machine keeps what the
      // record already knew: the phrase describes a computer, not a session.
      hardware: pending.hardware ?? existing?.hardware,
      machineId: pending.machineId ?? existing?.machineId,
      clientId: pending.clientId,
      clientMode: pending.clientMode,
      ...(resolvedClientVersion ? { clientVersion: resolvedClientVersion } : {}),
      ...(resolvedSurface ? { surface: resolvedSurface } : {}),
      role: pending.role,
      roles,
      scopes: approvedScopes,
      approvedScopes,
      remoteIp: pending.remoteIp,
      tokens,
      label: existing?.label,
      labelNumbered: existing?.labelNumbered,
      lastConnectedAtMs: existing?.lastConnectedAtMs,
      lastDisconnectedAtMs: existing?.lastDisconnectedAtMs,
      // A role or scope added to a device signed in to the platform keeps it signed in that way.
      platformSignIn: existing?.platformSignIn,
      signedInUserId: resolvedSignedInUserId,
      ...(resolvedSignInMethod ? { signInMethod: resolvedSignInMethod } : {}),
      createdAtMs: existing?.createdAtMs ?? now,
      approvedAtMs: now,
    };
    delete state.pendingById[requestId];
    const { replaced, replacedEndingIds, carried } =
      options?.replace === false || !pending.sameMachineAs?.length
        ? { replaced: [] as string[], replacedEndingIds: [] as string[], carried: undefined }
        : replaceSameMachineDevices({
            state,
            device,
            targets: pending.sameMachineAs,
            connectedDeviceIds: options?.connectedDeviceIds,
            forget: options?.forgetReplaced === true,
          });
    // A name given by hand comes with the computer; the new pairing is
    // otherwise named afresh below, as the device in use.
    if (!device.label && carried) {
      device.label = carried.label;
    }
    // After the replaced rows have gone, so a reinstall's old row holds no name
    // against it. A new pairing is the device in use, so it takes its machine's
    // own name where it may (operator ruling 2026-11-18); a re-approval keeps
    // the name the device has.
    const plainNamed =
      !existing && isDeviceNameMovable(device)
        ? withPlainNameIfFree(state, device, options?.connectedDeviceIds)
        : undefined;
    const named = plainNamed ?? withUniqueName(device, existing?.displayName, Object.values(state.pairedByDeviceId));
    state.pairedByDeviceId[named.deviceId] = named;
    options?.onWrite?.(existing, named);
    if (replacedEndingIds.length > 0) {
      recordDeviceAccessEnded(...replacedEndingIds);
    }
    await persistState(state, baseDir);
    await removePushRegistrationsForDevices(replaced, baseDir);
    return { status: "approved", requestId, device: named, replaced };
  });
}

export async function rejectDevicePairing(
  requestId: string,
  baseDir?: string,
): Promise<{ requestId: string; deviceId: string } | null> {
  return await withLock(async () => {
    return await rejectPendingPairingRequest<DevicePairingPendingRequest, DevicePairingStateFile, "deviceId">({
      requestId,
      idKey: "deviceId",
      loadState: () => loadState(baseDir),
      persistState: (state) => persistState(state, baseDir),
      getId: (pending: DevicePairingPendingRequest) => pending.deviceId,
    });
  });
}

/**
 * What goes with a paired record. Here, in the store, so every path that takes
 * a device away (the Devices page, a companion signing itself out, a
 * reinstall's retired row, a sign-in that is undone) takes the phone's
 * notification tokens and any paired-computer harness consent with it and none
 * has to remember to.
 */
async function dropWhatHangsOffDevice(deviceId: string, baseDir: string | undefined): Promise<void> {
  await removePushRegistrationsForDevices([deviceId], baseDir);
  try {
    revokeOrdinaryHarnessComputerConsentForComputer({ nodeId: deviceId, ...(baseDir ? { stateDir: baseDir } : {}) });
  } catch {
    // Best-effort: pairing removal has already persisted and access ending is recorded.
  }
  try {
    const { getAcpSessionManager } = await import("../acp/control-plane/manager.js");
    await getAcpSessionManager().endOrdinaryHarnessSessionsOnComputer({
      nodeId: deviceId,
      reason: "device-unpaired",
    });
  } catch {
    // Best-effort: runtime authorization and warm-handle checks also fail closed.
  }
}

/**
 * Drop a paired device record.
 *
 * `revoke` decides whether the deviceId also joins the permanent denylist that
 * `isDeviceRevoked` reads, and the two callers mean genuinely different things.
 *
 * An operator removing a device from the Devices page means "this device must
 * not come back", so that path denylists: a browser that still holds a live
 * sidecar session would otherwise mint a fresh bootstrap token and silently
 * re-pair seconds later.
 *
 * A device removing ITSELF -- Sidekick signing out on the user's own computer,
 * or an agent forgetting a stale pairing -- means "forget this pairing". The
 * denylist is permanent by design, so using it there would burn that computer's
 * device identity: the same machine signs in again the next day, is refused,
 * and mints a new deviceId, which is exactly how one computer ends up with
 * several rows on the Devices page (operator finding, 2026-09-06).
 */
export async function removePairedDevice(
  deviceId: string,
  baseDir?: string,
  options?: { revoke?: boolean },
): Promise<{ deviceId: string } | null> {
  const revoke = options?.revoke ?? true;
  return await withLock(async () => {
    const state = await loadState(baseDir);
    const normalized = normalizeDeviceId(deviceId);
    const removed = normalized ? state.pairedByDeviceId[normalized] : undefined;
    if (!normalized || !removed) {
      return null;
    }
    delete state.pairedByDeviceId[normalized];
    if (revoke) {
      // [patch:g1] Denylist so a still-open browser cannot silently re-pair. A device signed in to the platform would
      // otherwise come straight back under a new key with its next instance token, so its platform id goes too, for
      // good (`platformDeviceRevocationId` says the way back: a new sign-in to the platform is a new device).
      for (const id of revocationIdsFor(normalized, removed)) {
        state.revokedDeviceIds.add(id);
      }
    }
    recordDeviceAccessEnded(...revocationIdsFor(normalized, removed));
    await persistState(state, baseDir);
    await dropWhatHangsOffDevice(normalized, baseDir);
    return { deviceId: normalized };
  });
}

export type SetPairedDeviceLabelResult =
  /** `label` is the name the device now carries, which a cleared label may still number. */
  | { status: "renamed"; deviceId: string; label?: string }
  /** Another paired device already shows this name, as `takenBy`. */
  | { status: "name-taken"; takenBy: string }
  | null;

/**
 * Set or clear the operator's name for a paired device.
 *
 * Returns null for a device that is not paired, so the caller can say "unknown
 * deviceId" in the same words every other device method uses. A name another
 * paired device already shows is refused rather than numbered: the operator
 * typed it and would not recognise "Kitchen (2)" as what they asked for.
 * Passing no label clears it, which is how the machine's own name comes back,
 * numbered when another device shows that name.
 */
export async function setPairedDeviceLabel(
  deviceId: string,
  label: string | undefined,
  baseDir?: string,
): Promise<SetPairedDeviceLabelResult> {
  return await withLock(async () => {
    const state = await loadState(baseDir);
    const normalized = normalizeDeviceId(deviceId);
    const existing = normalized ? state.pairedByDeviceId[normalized] : undefined;
    if (!existing) {
      return null;
    }
    const others = Object.values(state.pairedByDeviceId);
    const takenBy = label ? deviceNameTakenBy(label, others, normalized) : undefined;
    if (takenBy) {
      return { status: "name-taken", takenBy };
    }
    const named = withUniqueName({ ...existing, label, labelNumbered: undefined }, existing.displayName, others);
    state.pairedByDeviceId[normalized] = named;
    await persistState(state, baseDir);
    return { status: "renamed", deviceId: normalized, label: named.label };
  });
}

/**
 * Give every paired device a name of its own, for the rows an older build
 * paired under the same name.
 *
 * An idempotent boot reconciliation, like the reserved identity's: it writes
 * only when two devices show the same name, and then the device in use keeps
 * it and the others are numbered (`infra/paired-device-names.ts`, operator
 * ruling 2026-11-18). A name given by hand is never renamed, even where two
 * clash, and a device that clashes with nothing is never touched. The protected
 * devices (the runtime's own identity) are never renamed, but count as holding
 * their names.
 */
export async function ensureUniquePairedDeviceNames(
  params: { protectedDeviceIds?: Iterable<string>; baseDir?: string } = {},
): Promise<{ renamed: string[] }> {
  const protectedIds = new Set([...(params.protectedDeviceIds ?? [])].map((id) => normalizeDeviceId(id)));
  const movable = (device: PairedDevice) => !protectedIds.has(device.deviceId) && !isDeviceNameGivenByHand(device);
  return await withLock(async () => {
    const state = await loadState(params.baseDir);
    // The names that cannot move first, then the device in use: each device
    // keeps its name unless one before it shows that name.
    const devices = Object.values(state.pairedByDeviceId).toSorted(
      (a, b) => Number(movable(a)) - Number(movable(b)) || compareDevicesInUse(a, b),
    );
    const renamed: string[] = [];
    for (const [index, device] of devices.entries()) {
      const shown = resolveShownDeviceName(device);
      if (!shown || !movable(device)) {
        continue;
      }
      const key = deviceNameKey(shown);
      const before = devices.slice(0, index).some((other) => {
        const name = resolveShownDeviceName(other);
        return name !== undefined && deviceNameKey(name) === key;
      });
      if (!before) {
        continue;
      }
      const label = uniqueDeviceLabel(device, devices, DEVICE_LABEL_MAX_CHARS);
      const next: PairedDevice = { ...device, label, labelNumbered: true };
      devices[index] = next;
      state.pairedByDeviceId[device.deviceId] = next;
      renamed.push(device.deviceId);
    }
    if (renamed.length > 0) {
      await persistState(state, params.baseDir);
    }
    return { renamed };
  });
}

export type PairedDeviceNamesInUse =
  | { status: "read"; renames: PairedDeviceRename[] }
  /** The store is there and cannot be read, so nothing can be said about it. */
  | { status: "unreadable" };

/**
 * The one-time pass that gave each device in use its plain name (operator
 * ruling 2026-11-18), or with `write: false` what it would rename.
 *
 * The rule before it gave a name to the device that held it first, so the
 * live device of a re-paired browser or computer showed a number behind its
 * dead rows; this gives every group of devices showing one machine's name its
 * names afresh, the device in use plain and the rest numbered from 2 in order
 * of use (`planDeviceNamesInUse`). Names given by hand stand.
 *
 * Synchronous, for the migration runner
 * (`migrations/2026-11-18-paired-device-names-in-use.ts`), which runs before
 * the gateway takes a connection, so nothing can hold the store's lock. Writes
 * only paired.json, and only when something changes.
 */
export function namePairedDevicesInUseSync(params: { write: boolean; baseDir?: string }): PairedDeviceNamesInUse {
  const { pairedPath } = resolvePairingPaths(params.baseDir, "devices");
  if (!existsSync(pairedPath)) {
    return { status: "read", renames: [] };
  }
  let paired: unknown;
  try {
    const text = readFileSync(pairedPath, "utf8");
    // An empty file is an empty store, as the store's own reader takes it.
    paired = text.trim() ? JSON.parse(text) : {};
  } catch {
    return { status: "unreadable" };
  }
  if (!paired || typeof paired !== "object" || Array.isArray(paired)) {
    return { status: "unreadable" };
  }
  const devices = paired as Record<string, PairedDevice>;
  const renames = planDeviceNamesInUse(Object.values(devices));
  if (params.write && renames.length > 0) {
    for (const rename of renames) {
      const device = devices[rename.deviceId];
      if (device) {
        devices[rename.deviceId] = { ...device, label: rename.label, labelNumbered: rename.labelNumbered };
      }
    }
    writeTextFileAtomicSync(pairedPath, JSON.stringify(devices, null, 2), { mode: 0o600 });
  }
  return { status: "read", renames };
}

/**
 * Stamp a device as having just connected, and hand back what the record knows.
 *
 * Called once per completed handshake. The record comes back so the caller can
 * read the operator's label off it without a second load -- the node registry
 * wants it at exactly this moment, to name the computer in the standing prompt
 * line. Silent for a device that is not paired: the reserved identity and the
 * unpaired connections that never reach the store both take this path.
 */
export async function markDevicePairingConnected(
  deviceId: string,
  atMs?: number,
  baseDir?: string,
  options: {
    connectedDeviceIds?: ReadonlySet<string>;
    signedInUserId?: string;
    sessionUserId?: string;
    signInMethod?: DeviceSignInMethod;
    clientVersion?: string;
    surface?: DeviceSurface;
  } = {},
): Promise<PairedDevice | null> {
  return await withLock(async () => {
    const state = await loadState(baseDir);
    const normalized = normalizeDeviceId(deviceId);
    const existing = normalized ? state.pairedByDeviceId[normalized] : undefined;
    if (!existing) {
      return null;
    }
    const signedInUserId = options.signedInUserId ?? existing.signedInUserId ?? options.sessionUserId;
    const signInMethod =
      normalizeDeviceSignInMethod(options.signInMethod) ?? normalizeDeviceSignInMethod(existing.signInMethod);
    const clientVersion = options.clientVersion ?? existing.clientVersion;
    const surface = resolveReconnectDeviceSurface({ existing: existing.surface, incoming: options.surface });
    const stamped: PairedDevice = {
      ...existing,
      lastConnectedAtMs: atMs ?? Date.now(),
      ...(signedInUserId ? { signedInUserId } : {}),
      ...(signInMethod ? { signInMethod } : {}),
      ...(clientVersion ? { clientVersion } : {}),
      ...(surface ? { surface } : {}),
    };
    // A device showing a number this store gave takes its machine's own name
    // back once no other device shows it, or once the one showing it is stale:
    // the device in use keeps the plain name (operator ruling 2026-11-18), and
    // two live devices never swap.
    const plainNamed =
      stamped.labelNumbered && isDeviceNameMovable(stamped)
        ? withPlainNameIfFree(state, stamped, options.connectedDeviceIds)
        : undefined;
    const device = plainNamed ?? stamped;
    state.pairedByDeviceId[normalized] = device;
    await persistState(state, baseDir);
    return device;
  });
}

/**
 * Stamp a device as having just disconnected.
 *
 * Written from the socket close, so it records what this gateway watched rather
 * than what the device claims. A superseded socket from a reconnect closes late
 * and stamps a moment the device was in fact connected through; nothing decides
 * anything on this stamp alone, because `connected` is read live.
 */
export async function markDevicePairingDisconnected(
  deviceId: string,
  atMs?: number,
  baseDir?: string,
): Promise<PairedDevice | null> {
  return await withLock(async () => {
    const state = await loadState(baseDir);
    const normalized = normalizeDeviceId(deviceId);
    const existing = normalized ? state.pairedByDeviceId[normalized] : undefined;
    if (!existing) {
      return null;
    }
    const device: PairedDevice = { ...existing, lastDisconnectedAtMs: atMs ?? Date.now() };
    state.pairedByDeviceId[normalized] = device;
    await persistState(state, baseDir);
    return device;
  });
}

/**
 * Forget every paired device nothing has seen for `STALE_AFTER_DAYS`.
 *
 * FORGET, never revoke: a stale row is usually a computer that is simply not in
 * use, and burning its device identity would mean the machine that comes back
 * next month is refused and mints a second row -- the very duplicate this round
 * exists to remove (`removePairedDevice`).
 *
 * Two kinds of row are never touched whatever their stamps say. A connected one
 * is in use by definition, and the caller supplies that set because the live
 * connection table is the gateway's to read, not the store's. The reserved
 * internal identity is the runtime's own, and removing it would unpair the
 * instance from itself.
 */
export async function forgetStaleDevices(params: {
  connectedDeviceIds: Iterable<string>;
  protectedDeviceIds?: Iterable<string>;
  now?: number;
  baseDir?: string;
}): Promise<{ forgotten: string[] }> {
  const connected = new Set([...params.connectedDeviceIds].map((id) => normalizeDeviceId(id)));
  const protectedIds = new Set([...(params.protectedDeviceIds ?? [])].map((id) => normalizeDeviceId(id)));
  return await withLock(async () => {
    const state = await loadState(params.baseDir);
    const now = params.now ?? Date.now();
    const forgotten: string[] = [];
    const forgottenEndingIds: string[] = [];
    for (const [deviceId, device] of Object.entries(state.pairedByDeviceId)) {
      if (connected.has(deviceId) || protectedIds.has(deviceId)) {
        continue;
      }
      if (!isPairedDeviceStale({ device, connected: false, now })) {
        continue;
      }
      delete state.pairedByDeviceId[deviceId];
      forgotten.push(deviceId);
      forgottenEndingIds.push(...revocationIdsFor(deviceId, device));
    }
    if (forgotten.length > 0) {
      recordDeviceAccessEnded(...forgottenEndingIds);
      await persistState(state, params.baseDir);
      await removePushRegistrationsForDevices(forgotten, params.baseDir);
      for (const deviceId of forgotten) {
        try {
          revokeOrdinaryHarnessComputerConsentForComputer({
            nodeId: deviceId,
            ...(params.baseDir ? { stateDir: params.baseDir } : {}),
          });
        } catch {
          // Best-effort: stale pairing removal has already persisted and access ending is recorded.
        }
        try {
          const { getAcpSessionManager } = await import("../acp/control-plane/manager.js");
          await getAcpSessionManager().endOrdinaryHarnessSessionsOnComputer({
            nodeId: deviceId,
            reason: "device-forgotten-stale",
          });
        } catch {
          // Best-effort: runtime authorization and warm-handle checks also fail closed.
        }
      }
    }
    return { forgotten };
  });
}

export async function updatePairedDeviceMetadata(
  deviceId: string,
  patch: Partial<Omit<PairedDevice, "deviceId" | "createdAtMs" | "approvedAtMs" | "approvedScopes">>,
  baseDir?: string,
): Promise<void> {
  return await withLock(async () => {
    const state = await loadState(baseDir);
    const existing = state.pairedByDeviceId[normalizeDeviceId(deviceId)];
    if (!existing) {
      return;
    }
    const roles = mergeRoles(existing.roles, existing.role, patch.role);
    const scopes = mergeScopes(existing.scopes, patch.scopes);
    const surface =
      "surface" in patch && patch.surface === undefined
        ? undefined
        : resolveReconnectDeviceSurface({ existing: existing.surface, incoming: patch.surface });
    const device: PairedDevice = {
      ...existing,
      ...patch,
      ...(surface !== undefined || "surface" in patch ? { surface } : {}),
      deviceId: existing.deviceId,
      createdAtMs: existing.createdAtMs,
      approvedAtMs: existing.approvedAtMs,
      approvedScopes: existing.approvedScopes,
      role: patch.role ?? existing.role,
      roles,
      scopes,
    };
    // A reconnect may report a new machine name, and that one may be another
    // device's: it is numbered here, before the connect hands the record to the
    // node registry that names the computer on the standing line.
    state.pairedByDeviceId[deviceId] = withUniqueName(
      device,
      existing.displayName,
      Object.values(state.pairedByDeviceId),
    );
    await persistState(state, baseDir);
  });
}

/** What binding a record to a platform device came to (`platform-device-binding.ts`). */
export type PlatformSignInBindOutcome =
  | { kind: "bound"; previous: PlatformSignInBinding | null }
  /** Another record, under another key, already holds this platform device; nothing was written. */
  | { kind: "bound-elsewhere"; deviceId: string }
  | { kind: "missing" };

/**
 * The Arc device id of the record bound to this platform device, or null. One record holds a platform device at a time
 * (`bindPairedDeviceToPlatformDevice`), so there is at most one.
 */
export async function findPlatformDeviceRecord(platformDeviceId: string, baseDir?: string): Promise<string | null> {
  const state = await loadState(baseDir);
  return boundRecordOf(state, platformDeviceId.trim())?.deviceId ?? null;
}

/**
 * Bind a record to the platform device it signed in as, unless another record already holds that platform device:
 * the check and the write are one step under the store's lock, so two keys connecting with the same `device_id` at
 * once cannot both bind. The record that holds it keeps it until the owner forgets or revokes it.
 */
export async function bindPairedDeviceToPlatformDevice(
  deviceId: string,
  binding: PlatformSignInBinding,
  baseDir?: string,
  onWrite?: OnRecordWrite,
): Promise<PlatformSignInBindOutcome> {
  return await withLock(async () => {
    const state = await loadState(baseDir);
    const normalized = normalizeDeviceId(deviceId);
    const existing = state.pairedByDeviceId[normalized];
    if (!existing) {
      return { kind: "missing" };
    }
    const holder = boundRecordOf(state, binding.deviceId);
    if (holder && holder.deviceId !== normalized) {
      return { kind: "bound-elsewhere", deviceId: holder.deviceId };
    }
    const previous = existing.platformSignIn ?? null;
    const bound: PairedDevice = { ...existing, platformSignIn: { ...binding } };
    onWrite?.(existing, bound);
    if (previous?.deviceId !== binding.deviceId || previous?.subject !== binding.subject) {
      state.pairedByDeviceId[normalized] = bound;
      await persistState(state, baseDir);
    }
    return { kind: "bound", previous };
  });
}

/** Take the record away, put `binding` on it (null for none), or leave it as it is. */
export type PlatformSignInUndo = "remove" | { binding: PlatformSignInBinding | null } | undefined;

/**
 * Take back what platform sign-ins that did not go through wrote for a device (`platform-sign-in-writes.ts`). `decide`
 * is asked about the record as it is now, and its answer is carried out in the same step under the store's lock. The
 * device is not denylisted, and a platform device that another record holds by now is not put back.
 */
export async function undoPlatformSignInWrites(
  deviceId: string,
  decide: (record: PairedDevice) => PlatformSignInUndo,
  baseDir?: string,
): Promise<void> {
  await withLock(async () => {
    const state = await loadState(baseDir);
    const normalized = normalizeDeviceId(deviceId);
    const existing = state.pairedByDeviceId[normalized];
    const undo = existing && decide(existing);
    if (!undo) {
      return;
    }
    if (undo === "remove") {
      delete state.pairedByDeviceId[normalized];
      await persistState(state, baseDir);
      await dropWhatHangsOffDevice(normalized, baseDir);
      return;
    }
    const holder = undo.binding ? boundRecordOf(state, undo.binding.deviceId) : undefined;
    const binding = holder && holder.deviceId !== normalized ? null : undo.binding;
    const { platformSignIn: _written, ...rest } = existing;
    state.pairedByDeviceId[normalized] = binding ? { ...rest, platformSignIn: { ...binding } } : rest;
    await persistState(state, baseDir);
  });
}

function boundRecordOf(state: DevicePairingStateFile, platformDeviceId: string): PairedDevice | undefined {
  return Object.values(state.pairedByDeviceId).find((device) => device.platformSignIn?.deviceId === platformDeviceId);
}

export function summarizeDeviceTokens(
  tokens: Record<string, DeviceAuthToken> | undefined,
): DeviceAuthTokenSummary[] | undefined {
  if (!tokens) {
    return undefined;
  }
  const summaries = Object.values(tokens)
    .map((token) => ({
      role: token.role,
      scopes: token.scopes,
      createdAtMs: token.createdAtMs,
      rotatedAtMs: token.rotatedAtMs,
      revokedAtMs: token.revokedAtMs,
      lastUsedAtMs: token.lastUsedAtMs,
    }))
    .toSorted((a, b) => a.role.localeCompare(b.role));
  return summaries.length > 0 ? summaries : undefined;
}

export async function verifyDeviceToken(params: {
  deviceId: string;
  token: string;
  role: string;
  scopes: string[];
  baseDir?: string;
}): Promise<{ ok: boolean; reason?: string }> {
  return await withLock(async () => {
    const state = await loadState(params.baseDir);
    const device = getPairedDeviceFromState(state, params.deviceId);
    if (!device) {
      return { ok: false, reason: "device-not-paired" };
    }
    const role = normalizeRole(params.role);
    if (!role) {
      return { ok: false, reason: "role-missing" };
    }
    const entry = device.tokens?.[role];
    if (!entry) {
      return { ok: false, reason: "token-missing" };
    }
    if (entry.revokedAtMs) {
      return { ok: false, reason: "token-revoked" };
    }
    if (isDeviceRevokedInState(state, device.deviceId, device)) {
      return { ok: false, reason: "device-revoked" };
    }
    if (platformDeviceTokensUnretired && device.platformSignIn) {
      return { ok: false, reason: "token-unretired" };
    }
    if (!verifyPairingToken(params.token, entry.token)) {
      return { ok: false, reason: "token-mismatch" };
    }
    const approvedScopes = resolveApprovedDeviceScopeBaseline(device);
    if (
      !scopesWithinApprovedDeviceBaseline({
        role,
        scopes: entry.scopes,
        approvedScopes,
      })
    ) {
      return { ok: false, reason: "scope-mismatch" };
    }
    const requestedScopes = normalizeDeviceAuthScopes(params.scopes);
    if (!roleScopesAllow({ role, requestedScopes, allowedScopes: entry.scopes })) {
      return { ok: false, reason: "scope-mismatch" };
    }
    entry.lastUsedAtMs = Date.now();
    device.tokens ??= {};
    device.tokens[role] = entry;
    state.pairedByDeviceId[device.deviceId] = device;
    await persistState(state, params.baseDir);
    return { ok: true };
  });
}

export async function ensureDeviceToken(params: {
  deviceId: string;
  role: string;
  scopes: string[];
  baseDir?: string;
  onWrite?: OnRecordWrite;
}): Promise<DeviceAuthToken | null> {
  return await withLock(async () => {
    const state = await loadState(params.baseDir);
    const requestedScopes = normalizeDeviceAuthScopes(params.scopes);
    const context = resolveDeviceTokenUpdateContext({
      state,
      deviceId: params.deviceId,
      role: params.role,
    });
    if (!context) {
      return null;
    }
    const { device, role, tokens, existing } = context;
    if (isDeviceRevokedInState(state, device.deviceId, device)) {
      return null;
    }
    const approvedScopes = resolveApprovedDeviceScopeBaseline(device);
    if (
      !scopesWithinApprovedDeviceBaseline({
        role,
        scopes: requestedScopes,
        approvedScopes,
      })
    ) {
      return null;
    }
    if (existing && !existing.revokedAtMs) {
      const existingWithinApproved = scopesWithinApprovedDeviceBaseline({
        role,
        scopes: existing.scopes,
        approvedScopes,
      });
      if (existingWithinApproved && roleScopesAllow({ role, requestedScopes, allowedScopes: existing.scopes })) {
        return existing;
      }
    }
    const now = Date.now();
    const next = buildDeviceAuthToken({
      role,
      scopes: requestedScopes,
      existing,
      now,
      rotatedAtMs: existing ? now : undefined,
    });
    tokens[role] = next;
    params.onWrite?.(device, { ...device, tokens });
    device.tokens = tokens;
    state.pairedByDeviceId[device.deviceId] = device;
    await persistState(state, params.baseDir);
    return next;
  });
}

function resolveDeviceTokenUpdateContext(params: { state: DevicePairingStateFile; deviceId: string; role: string }): {
  device: PairedDevice;
  role: string;
  tokens: Record<string, DeviceAuthToken>;
  existing: DeviceAuthToken | undefined;
} | null {
  const device = getPairedDeviceFromState(params.state, params.deviceId);
  if (!device) {
    return null;
  }
  const role = normalizeRole(params.role);
  if (!role) {
    return null;
  }
  const tokens = cloneDeviceTokens(device);
  const existing = tokens[role];
  return { device, role, tokens, existing };
}

export async function rotateDeviceToken(params: {
  deviceId: string;
  role: string;
  scopes?: string[];
  baseDir?: string;
}): Promise<RotateDeviceTokenResult> {
  return await withLock(async () => {
    const state = await loadState(params.baseDir);
    const context = resolveDeviceTokenUpdateContext({
      state,
      deviceId: params.deviceId,
      role: params.role,
    });
    if (!context) {
      return { ok: false, reason: "unknown-device-or-role" };
    }
    const { device, role, tokens, existing } = context;
    if (isDeviceRevokedInState(state, device.deviceId, device)) {
      return { ok: false, reason: "device-revoked" };
    }
    const requestedScopes = normalizeDeviceAuthScopes(params.scopes ?? existing?.scopes ?? device.scopes);
    const approvedScopes = resolveApprovedDeviceScopeBaseline(device);
    // A node pairs with no scopes and its record keeps no baseline (`roleAllowsAbsentApprovedScopeBaseline`), so its
    // zero-scope token rotates like `ensureDeviceToken` issues it; an operator record without one stays refused.
    if (!approvedScopes && !roleAllowsAbsentApprovedScopeBaseline(role)) {
      return { ok: false, reason: "missing-approved-scope-baseline" };
    }
    if (
      !scopesWithinApprovedDeviceBaseline({
        role,
        scopes: requestedScopes,
        approvedScopes,
      })
    ) {
      return { ok: false, reason: "scope-outside-approved-baseline" };
    }
    const now = Date.now();
    const next = buildDeviceAuthToken({
      role,
      scopes: requestedScopes,
      existing,
      now,
      rotatedAtMs: now,
    });
    tokens[role] = next;
    device.tokens = tokens;
    state.pairedByDeviceId[device.deviceId] = device;
    await persistState(state, params.baseDir);
    return { ok: true, entry: next };
  });
}

/**
 * Rotate the tokens of every paired device `matches` picks, in every role or only in `roles`, and name the devices.
 * The pairings stay. One write, so either all of them changed or none did.
 */
export async function rotateDeviceTokensWhere(params: {
  matches: (device: PairedDevice) => boolean;
  roles?: readonly string[];
  baseDir?: string;
}): Promise<string[]> {
  return await withLock(async () => {
    const state = await loadState(params.baseDir);
    const now = Date.now();
    const picked: string[] = [];
    for (const [deviceId, device] of Object.entries(state.pairedByDeviceId)) {
      if (!params.matches(device)) {
        continue;
      }
      picked.push(deviceId);
      const tokens = { ...device.tokens };
      for (const [role, existing] of Object.entries(tokens)) {
        if (existing && !existing.revokedAtMs && (!params.roles || params.roles.includes(role))) {
          tokens[role] = buildDeviceAuthToken({ role, scopes: existing.scopes, existing, now, rotatedAtMs: now });
        }
      }
      state.pairedByDeviceId[deviceId] = { ...device, tokens };
    }
    if (picked.length > 0) {
      await persistState(state, params.baseDir);
    }
    return picked;
  });
}

export async function revokeDeviceToken(params: {
  deviceId: string;
  role: string;
  baseDir?: string;
}): Promise<DeviceAuthToken | null> {
  return await withLock(async () => {
    const state = await loadState(params.baseDir);
    const device = state.pairedByDeviceId[normalizeDeviceId(params.deviceId)];
    if (!device) {
      return null;
    }
    const role = normalizeRole(params.role);
    if (!role) {
      return null;
    }
    if (!device.tokens?.[role]) {
      return null;
    }
    const now = Date.now();
    const tokens: Record<string, DeviceAuthToken> = {};
    for (const [tokenRole, tokenEntry] of Object.entries(device.tokens)) {
      tokens[tokenRole] = tokenEntry.revokedAtMs ? { ...tokenEntry } : { ...tokenEntry, revokedAtMs: now };
    }
    const entry = tokens[role];
    device.tokens = tokens;
    state.pairedByDeviceId[device.deviceId] = device;
    // [patch:g1] Denylist the revoked device so it cannot silently re-pair, and the platform device it is bound to.
    for (const id of revocationIdsFor(params.deviceId, device)) {
      state.revokedDeviceIds.add(id);
    }
    for (const [pendingId, pendingReq] of Object.entries(state.pendingById)) {
      if (normalizeDeviceId(pendingReq.deviceId) === device.deviceId) {
        delete state.pendingById[pendingId];
      }
    }
    recordDeviceAccessEnded(...revocationIdsFor(device.deviceId, device));
    await persistState(state, params.baseDir);
    // A revoke of either role denylists the whole device, so it is told nothing more.
    await removePushRegistrationsForDevices([device.deviceId], params.baseDir);
    return entry;
  });
}

// [patch:g1] True if an operator has revoked/removed this deviceId. The runtime
// bootstrap auto-approve path consults this to refuse a silent re-pair; the
// browser must re-login with a fresh device identity (a new deviceId is not on
// the denylist). Permanent by design -- revoked deviceIds are never re-enabled.
export async function isDeviceRevoked(deviceId: string, baseDir?: string): Promise<boolean> {
  const normalized = normalizeDeviceId(deviceId);
  if (!normalized) {
    return false;
  }
  const state = await loadState(baseDir);
  return state.revokedDeviceIds.has(normalized);
}
