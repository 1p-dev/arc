import { randomUUID } from "node:crypto";
import { normalizeDeviceAuthScopes } from "../shared/device-auth.js";
import { resolveMissingRequestedScope, roleScopesAllow } from "../shared/operator-scope-compat.js";
import { deriveDeviceIdFromPublicKey, normalizeDevicePublicKeyBase64Url } from "./device-identity.js";
import {
  createAsyncLock,
  pruneExpiredPending,
  readJsonFile,
  resolvePairingPaths,
  writeJsonAtomic,
} from "./pairing-files.js";
import { rejectPendingPairingRequest } from "./pairing-pending.js";
import { generatePairingToken, verifyPairingToken } from "./pairing-token.js";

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
   * second time: two rows called `host.example.com` with nothing on screen to say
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
  clientId?: string;
  clientMode?: string;
  role?: string;
  roles?: string[];
  scopes?: string[];
  approvedScopes?: string[];
  remoteIp?: string;
  tokens?: Record<string, DeviceAuthToken>;
  createdAtMs: number;
  approvedAtMs: number;
};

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
  | { status: "approved"; requestId: string; device: PairedDevice }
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

async function loadState(baseDir?: string): Promise<DevicePairingStateFile> {
  const { pendingPath, pairedPath, revokedPath } = resolvePairingPaths(baseDir, "devices");
  const [pending, paired, revoked] = await Promise.all([
    readJsonFile<Record<string, DevicePairingPendingRequest>>(pendingPath),
    readJsonFile<Record<string, PairedDevice>>(pairedPath),
    readJsonFile<string[]>(revokedPath),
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

export async function approveDevicePairing(
  requestId: string,
  baseDir?: string,
): Promise<ApprovedDevicePairingResult | null>;
export async function approveDevicePairing(
  requestId: string,
  options: { callerScopes?: readonly string[] },
  baseDir?: string,
): Promise<ApproveDevicePairingResult>;
export async function approveDevicePairing(
  requestId: string,
  optionsOrBaseDir?: { callerScopes?: readonly string[] } | string,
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
      role: pending.role,
      roles,
      scopes: approvedScopes,
      approvedScopes,
      remoteIp: pending.remoteIp,
      tokens,
      createdAtMs: existing?.createdAtMs ?? now,
      approvedAtMs: now,
    };
    delete state.pendingById[requestId];
    state.pairedByDeviceId[device.deviceId] = device;
    await persistState(state, baseDir);
    return { status: "approved", requestId, device };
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
 * A device removing ITSELF -- Easy Rider signing out on the user's own computer,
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
    if (!normalized || !state.pairedByDeviceId[normalized]) {
      return null;
    }
    delete state.pairedByDeviceId[normalized];
    if (revoke) {
      // [patch:g1] Denylist so a still-open browser cannot silently re-pair.
      state.revokedDeviceIds.add(normalized);
    }
    await persistState(state, baseDir);
    return { deviceId: normalized };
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
    state.pairedByDeviceId[deviceId] = {
      ...existing,
      ...patch,
      deviceId: existing.deviceId,
      createdAtMs: existing.createdAtMs,
      approvedAtMs: existing.approvedAtMs,
      approvedScopes: existing.approvedScopes,
      role: patch.role ?? existing.role,
      roles,
      scopes,
    };
    await persistState(state, baseDir);
  });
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
    const requestedScopes = normalizeDeviceAuthScopes(params.scopes ?? existing?.scopes ?? device.scopes);
    const approvedScopes = resolveApprovedDeviceScopeBaseline(device);
    if (!approvedScopes) {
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
    const tokens = { ...device.tokens };
    const entry = { ...tokens[role], revokedAtMs: Date.now() };
    tokens[role] = entry;
    device.tokens = tokens;
    state.pairedByDeviceId[device.deviceId] = device;
    // [patch:g1] Denylist the revoked device so it cannot silently re-pair.
    state.revokedDeviceIds.add(normalizeDeviceId(params.deviceId));
    await persistState(state, params.baseDir);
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
