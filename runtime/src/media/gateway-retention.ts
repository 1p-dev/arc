/**
 * Whether the gateway owns the media directory's retention in this process.
 *
 * Three sweepers can reach `getMediaDir()`. The gateway's `media-cleanup`
 * maintenance job (`gateway/server-maintenance.ts`) sweeps it every hour with
 * the TTL from `media.ttlHours`, and with no `media.ttlHours` nothing in the
 * gateway deletes media by age. The standalone media host (`media/server.ts`,
 * started on demand by `ensureMediaHosted`) has two of its own, both with a
 * two-minute TTL over top-level files and the first level of subdirectories:
 * its cleanup timer, and the sweep `saveMediaSource` runs before each save,
 * which is the first thing `ensureMediaHosted` does. In a process that runs a
 * gateway either would remove gateway media long before the configured TTL, and
 * sweep a directory the gateway already sweeps, so the gateway marks the
 * directory as its own here, the host stands its timer down and a save skips
 * its sweep.
 *
 * The host's `GET /media/:id` route does not read the mark. Its ids cannot name
 * a subdirectory, so it serves only top-level files, which is where
 * `saveMediaSource` puts the host's copies, and it keeps deleting each one once
 * served or once older than the host's TTL. Those are short-lived copies made
 * to be fetched once, and keeping them for `media.ttlHours` would leave every
 * expired one on disk.
 *
 * The mark lasts for the life of the process. A tenant restarts its gateway in
 * process, and between one gateway's stop and the next one's start the process
 * is still a gateway process whose media must be kept; each start writes the
 * TTL it was configured with.
 *
 * On `globalThis` under `Symbol.for`, because the plugin loader can evaluate a
 * core module a second time, and the mark the gateway writes through one copy
 * must be the one a host started through the other copy reads.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type GatewayMediaRetention = {
  /** The gateway's media TTL from `media.ttlHours`, or null when none is configured and media is kept. */
  ttlMs: number | null;
};

const GATEWAY_MEDIA_RETENTION_KEY = Symbol.for("player-one.media.gateway-retention");

function retentionSlot(): { current: GatewayMediaRetention | null } {
  return resolveGlobalSingleton(GATEWAY_MEDIA_RETENTION_KEY, () => ({ current: null }));
}

/** Called by the gateway's maintenance timers when they start: from now on the gateway owns media retention here. */
export function markGatewayMediaRetention(retention: GatewayMediaRetention): void {
  retentionSlot().current = { ttlMs: retention.ttlMs };
}

/** The gateway's hold on the media directory in this process, or null when no gateway has started here. */
export function readGatewayMediaRetention(): GatewayMediaRetention | null {
  return retentionSlot().current;
}

/** Forgets the mark. Tests only. */
export function __resetGatewayMediaRetentionForTest(): void {
  retentionSlot().current = null;
}
