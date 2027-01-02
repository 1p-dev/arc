/**
 * How a paired device signed in, recorded server-side when the pairing or its
 * credentials are issued.
 *
 * Stored on device codes, bootstrap tokens, companion renewal keys and paired
 * device records so each record keeps an authoritative provenance value across
 * reconnects and restarts. Records from before this field existed normalize to
 * `"unknown"` rather than blank.
 */
export const DEVICE_SIGN_IN_METHODS = [
  "extension-page",
  "extension-address",
  "loopback",
  "terminal-code",
  "phone-app",
  "phone-qr",
  "password",
  "oidc",
  "platform-token",
  "setup-code",
  "manual",
  "unknown",
] as const;

export type DeviceSignInMethod = (typeof DEVICE_SIGN_IN_METHODS)[number];

/**
 * The kind of surface a paired Sidekick node drives, kept on the pairing
 * record after disconnect. Derived server-side from connect-frame metadata and
 * capabilities, never copied from arbitrary client strings.
 */
export const DEVICE_SURFACES = ["browser", "computer"] as const;
export type DeviceSurface = (typeof DEVICE_SURFACES)[number];

export function normalizeDeviceSignInMethod(value: unknown): DeviceSignInMethod | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return (DEVICE_SIGN_IN_METHODS as readonly string[]).includes(value) ? (value as DeviceSignInMethod) : undefined;
}

export function normalizeDeviceSurface(value: unknown): DeviceSurface | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return (DEVICE_SURFACES as readonly string[]).includes(value) ? (value as DeviceSurface) : undefined;
}

/**
 * The provenance assigned to a device approved manually via `device.pair.approve`
 * or `/pair approve`, carrying forward `"extension-address"` or `"unknown"` when
 * the approving operator's own pairing has one of those (or no recorded method).
 */
export function resolveManualApprovalSignInMethod(approverSignInMethod: unknown): DeviceSignInMethod {
  const normalized = normalizeDeviceSignInMethod(approverSignInMethod);
  if (normalized === "extension-address") {
    return "extension-address";
  }
  if (!normalized || normalized === "unknown") {
    return "unknown";
  }
  return "manual";
}

/**
 * The provenance assigned to a setup code issued from an operator session (such
 * as `/pair` in webchat), carrying forward `"extension-address"` or `"unknown"`
 * when the issuing operator's own pairing has one of those (or no recorded method).
 */
export function resolveSetupCodeSignInMethod(issuerSignInMethod: unknown): DeviceSignInMethod {
  const normalized = normalizeDeviceSignInMethod(issuerSignInMethod);
  if (normalized === "extension-address") {
    return "extension-address";
  }
  if (!normalized || normalized === "unknown") {
    return "unknown";
  }
  return "setup-code";
}

/**
 * Combine an existing pairing's `signInMethod` with an approval's `signInMethod`.
 *
 * When `replace` is true (verified bootstrap-token or platform-token auth), the
 * incoming method replaces the stored one. Otherwise (repairs and upgrades), an
 * `"extension-address"` or `"unknown"` approver carries forward onto the upgraded
 * pairing (without downgrading `"extension-address"` to `"unknown"`), while a
 * `"manual"` approval preserves whatever provenance the pairing already holds.
 */
export function resolveApprovedDeviceSignInMethod(params: {
  existing?: unknown;
  incoming?: unknown;
  replace?: boolean;
}): DeviceSignInMethod | undefined {
  const existing = normalizeDeviceSignInMethod(params.existing);
  const incoming = normalizeDeviceSignInMethod(params.incoming);
  if (params.replace) {
    return incoming ?? existing;
  }
  if (incoming === "extension-address") {
    return "extension-address";
  }
  if (incoming === "unknown") {
    return existing === "extension-address" ? "extension-address" : "unknown";
  }
  return existing;
}

/**
 * Combine a node's stored surface with a reconnect-derived surface without
 * downgrading a recorded `"browser"` surface to `"computer"` on reconnect.
 */
export function resolveReconnectDeviceSurface(params: {
  existing?: unknown;
  incoming?: unknown;
}): DeviceSurface | undefined {
  const existing = normalizeDeviceSurface(params.existing);
  const incoming = normalizeDeviceSurface(params.incoming);
  if (existing === "browser" && incoming === "computer") {
    return "browser";
  }
  return incoming ?? existing;
}
