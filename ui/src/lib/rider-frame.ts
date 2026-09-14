import type { ConnectionStatus, GatewayConfig } from "@/gateway/types";
import { normaliseUrl } from "@/gateway/settings";
import type { Presentation } from "./presentation";

/**
 * The side panel, framed by the browser extension.
 *
 * The companion's web view is seeded by a script the shell installs before
 * the document runs (windows: ChatUrl.SeedScript). A browser extension has no
 * such hook into a cross-origin frame, so the panel and its host talk across
 * the frame boundary instead: the page says when it has no credentials, the
 * host answers with a one-time bootstrap token from the session it holds, and
 * the page pairs as its own device (planning/easy-rider/EXTENSION.md, "Reuse").
 * The other half of this contract is browser/chromium/src/shared/frame.ts in
 * the Rider repository; keep the two in step.
 *
 * Who may send what: the page listens to its parent window only, and only when
 * that parent is an extension origin, which is the only kind of parent the
 * gateway's `frame-ancestors` lets frame it. Nothing the page sends carries a
 * secret; the one secret the host sends is the token the page is about to
 * spend, posted to this page's origin alone.
 */

/** Page -> host: no credentials, the login form is what would show. */
export const RIDER_FRAME_NEEDS_SIGN_IN = "easy-rider:needs-sign-in";
/** Page -> host: connected. */
export const RIDER_FRAME_SIGNED_IN = "easy-rider:signed-in";
/** Host -> page: a gateway URL and a one-time bootstrap token to pair with. */
export const RIDER_FRAME_SIGN_IN = "easy-rider:sign-in";
/** Host -> page: end this page's own device and forget its credentials. */
export const RIDER_FRAME_SIGN_OUT = "easy-rider:sign-out";

export type RiderFrameSeed = { type: typeof RIDER_FRAME_SIGN_IN; url: string; bootstrapToken: string };
export type RiderFrameHostMessage = RiderFrameSeed | { type: typeof RIDER_FRAME_SIGN_OUT };

/** True when this document is the side panel inside another document. */
export function isFramedRiderPanel(
  presentation: Presentation,
  win: { parent: unknown; self: unknown } = window,
): boolean {
  return presentation.sidebar && win.parent !== win.self;
}

/** A browser extension's own origin, whichever engine minted it. */
export function isExtensionOrigin(origin: string): boolean {
  return /^(chrome|moz|safari-web|ms-browser)-extension:\/\/[^/]+$/.test(origin);
}

function isHostMessage(data: unknown): data is RiderFrameHostMessage {
  if (!data || typeof data !== "object") return false;
  const message = data as { type?: unknown; url?: unknown; bootstrapToken?: unknown };
  if (message.type === RIDER_FRAME_SIGN_OUT) return true;
  return (
    message.type === RIDER_FRAME_SIGN_IN &&
    typeof message.url === "string" &&
    message.url.length > 0 &&
    typeof message.bootstrapToken === "string" &&
    message.bootstrapToken.length > 0
  );
}

/**
 * The host's message, or null for anything else that arrives on `message`:
 * a message from any window but the parent, a parent that is not an
 * extension, or a shape the contract does not name.
 */
export function readHostMessage(
  event: { source: unknown; origin: string; data: unknown },
  parent: unknown,
): RiderFrameHostMessage | null {
  if (event.source !== parent) return null;
  if (!isExtensionOrigin(event.origin)) return null;
  return isHostMessage(event.data) ? event.data : null;
}

/**
 * Whether the page should ask its host for credentials: it has none, or the
 * gateway wants the device approved, which for a browser client means the
 * credentials it had are stale (SetupGate, PairingRequiredFallback).
 */
export function riderFrameNeedsSignIn(status: ConnectionStatus, configured: boolean): boolean {
  return !configured || status === "pairing-required";
}

/**
 * The stored gateway settings with the host's seed on top. Merged rather than
 * replaced, as the companion's seed script does: a device token the page has
 * already banked stays, and the bootstrap only matters if the gateway refuses
 * it (client.ts presents the device token first).
 */
export function seededGatewayConfig(current: GatewayConfig, seed: RiderFrameSeed): GatewayConfig {
  return { ...current, url: normaliseUrl(seed.url), bootstrapToken: seed.bootstrapToken };
}
