/**
 * Platform defaults for the two Control UI browser-trust toggles.
 *
 * The operator's ruling of 2026-09-08 made `gateway.controlUi.allowInsecureAuth`
 * and `gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback` the platform
 * default: every tenant was setting both to true by hand, so the gateway warned
 * at every boot about a configuration the platform itself prescribes. Unset now
 * means on, and only an explicit `false` turns either off.
 *
 * This module is the one owner of that fact. Never restate the default with a
 * bare `=== true` on either key: that spelling reads "unset" as "off" and would
 * silently harden a tenant the moment the explicit setting is removed from its
 * provisioned config.
 */

export const CONTROL_UI_ALLOW_INSECURE_AUTH_DEFAULT = true;
export const CONTROL_UI_HOST_HEADER_ORIGIN_FALLBACK_DEFAULT = true;

type ControlUiTrustToggles =
  | {
      allowInsecureAuth?: boolean;
      dangerouslyAllowHostHeaderOriginFallback?: boolean;
    }
  | null
  | undefined;

/**
 * True unless the operator explicitly set `allowInsecureAuth: false`.
 *
 * Turning it off requires a secure context (HTTPS or localhost) plus a device
 * identity for every Control UI browser session.
 */
export function resolveControlUiAllowInsecureAuth(controlUi: ControlUiTrustToggles): boolean {
  return controlUi?.allowInsecureAuth !== false;
}

/**
 * True unless the operator explicitly set
 * `dangerouslyAllowHostHeaderOriginFallback: false`.
 *
 * Turning it off means a browser origin has to match
 * `gateway.controlUi.allowedOrigins`; a non-loopback deployment with no origins
 * configured refuses to start.
 */
export function resolveControlUiHostHeaderOriginFallback(controlUi: ControlUiTrustToggles): boolean {
  return controlUi?.dangerouslyAllowHostHeaderOriginFallback !== false;
}

/** True only when the operator has pinned a toggle below the platform default. */
export function isControlUiTrustToggleDisabled(value: unknown): boolean {
  return value === false;
}
