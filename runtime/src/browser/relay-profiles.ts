import { createHash } from "node:crypto";
import type { BrowserProfileConfig } from "../config/config.js";

/**
 * The browser profiles that live CDP relays stand behind, owned by the runtime
 * and never written to `openclaw.json`.
 *
 * The browser layer addresses a browser by PROFILE NAME: every route in
 * `browser/routes/` resolves one, and the profile carries the `cdpUrl` that
 * `pw-session` dials. So the smallest way to let the existing browser tools
 * drive a person's own browser is to give that attachment a profile whose
 * `cdpUrl` is the relay's loopback endpoint -- nothing in the route layer,
 * the Playwright layer or the tool then has to learn what a relay is.
 *
 * It is deliberately not a config row. A relay's endpoint is a port it was
 * given at attach and it dies with the attachment, so a row on disk would
 * outlive the thing it names, come back after a crash pointing at nothing, and
 * put a compare-and-swap config write on the path of an ordinary tool call.
 * `openclaw.json` is the runtime's lifeline; an ephemeral attachment has no
 * business in it.
 *
 * `browser/config.ts` merges this map into every resolved profile table. That
 * is what makes the profile survive the route layer's hot reload, which rebuilds
 * `state.resolved` wholesale from disk on each request: a profile injected into
 * the state map alone would vanish on the very next call.
 */

/** What every relay profile's name begins with, so one read tells them apart. */
export const CDP_RELAY_PROFILE_PREFIX = "rider-";

/**
 * Its own color, so the Devices page and `browser profiles` do not show a
 * person's browser wearing a managed profile's.
 */
const CDP_RELAY_PROFILE_COLOR = "#7A5CFF";

const profilesByName = new Map<string, BrowserProfileConfig>();

/**
 * The profile name for a node, derived rather than allocated.
 *
 * Derived because both halves need it without passing it: the tool computes it
 * to address the routes, and the registry computes it to register and drop it.
 * The node id is slugged for the profile name rules (`profiles.ts`) and a digest
 * of the WHOLE id is appended, because slugging is lossy and two node ids that
 * slug alike would otherwise drive each other's browsers.
 */
export function cdpRelayProfileName(nodeId: string): string {
  const slug = nodeId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/, "");
  const digest = createHash("sha256").update(nodeId).digest("hex").slice(0, 8);
  return `${CDP_RELAY_PROFILE_PREFIX}${slug ? `${slug}-` : ""}${digest}`;
}

/**
 * Name this relay's endpoint as a profile, for as long as it is attached.
 *
 * `attachOnly` is the whole of the launch policy: there is no executable to
 * start for a person's browser, and an unreachable relay must say so rather
 * than have this runtime launch a Chromium of its own on the way past
 * (`server-context.availability.ts`).
 */
export function openCdpRelayProfile(params: { name: string; cdpUrl: string }): void {
  profilesByName.set(params.name, {
    cdpUrl: params.cdpUrl,
    attachOnly: true,
    color: CDP_RELAY_PROFILE_COLOR,
  });
}

/** The attachment ended: the name stops resolving to anything. */
export function closeCdpRelayProfile(name: string): void {
  profilesByName.delete(name);
}

/** Every live relay profile, for the one merge in `browser/config.ts`. */
export function cdpRelayProfiles(): Record<string, BrowserProfileConfig> {
  return Object.fromEntries(profilesByName);
}

export function isCdpRelayProfileName(name: string): boolean {
  return profilesByName.has(name);
}

// oxlint-disable-next-line no-underscore-dangle -- Explicit test-only state reset.
export function __resetCdpRelayProfilesForTests(): void {
  profilesByName.clear();
}
