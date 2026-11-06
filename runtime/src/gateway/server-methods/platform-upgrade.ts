/**
 * `platform.upgrade.status` and `platform.upgrade.start`: the instance's own
 * view of a control-plane upgrade, and the operator's button to start one
 * (private-repo/1p/plans/platform-sign-in/PLAN.md, "Platform link").
 *
 * `status` is a READ (`method-scopes.ts`, classified by name beside
 * `platform.versions`): it answers the poller's cache in
 * `platform/platform-link.ts`, refreshing first when the last attempt is older
 * than a minute, and says `configured: false` on a self-hosted install. `start`
 * is ADMIN: `POST` to the control plane is a mutation of a customer instance,
 * so only an operator pressing the button in the UI may cause it, and the call
 * is audited with the connection's actor line and the signed-in user's id.
 *
 * The acting user is resolved the way `instance.overview` resolves its `user`:
 * through the connection's device id and the process auth service. A
 * connection with no sign-in (direct mode, the CLI) still carries the admin
 * scope, so it may start the upgrade; the control plane then records the
 * instance itself as the caller.
 *
 * A `202` from the control plane means queued, not done: the pod is replaced
 * later, and the UI learns of the roll through its reconnect path. Nothing here
 * restarts the runtime.
 */
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  PLATFORM_LINK_FRESH_MS,
  refreshPlatformLink,
  requestPlatformUpgrade,
  type PlatformLinkSnapshot,
  type PlatformUpgradeStartResult,
} from "../../platform/platform-link.js";
import { formatControlPlaneActor, resolveControlPlaneActor } from "../control-plane-audit.js";
import { peekProcessPlayerOneAuthService } from "../player-one-auth-process.js";
import type { GatewayClient, GatewayRequestHandlers } from "./types.js";

export const PLATFORM_UPGRADE_STATUS_METHOD = "platform.upgrade.status";
export const PLATFORM_UPGRADE_START_METHOD = "platform.upgrade.start";

const log = createSubsystemLogger("gateway/platform-upgrade");

export type PlatformUpgradeActor = { id: string; username: string };

export type PlatformUpgradeHandlerDeps = {
  refresh: (opts: { maxAgeMs: number }) => Promise<PlatformLinkSnapshot>;
  start: (request: { userId?: string; userEmail?: string }) => Promise<PlatformUpgradeStartResult>;
  resolveUser: (client: GatewayClient | null) => PlatformUpgradeActor | undefined;
  log: { info: (message: string) => void; warn: (message: string) => void };
};

/**
 * The signed-in user behind an operator connection, or undefined. The same
 * lookup `instance.overview` makes: the device id on the connection, then the
 * process auth service's session for that device.
 */
export function resolvePlatformUpgradeActor(client: GatewayClient | null): PlatformUpgradeActor | undefined {
  const deviceId = client?.connect?.device?.id?.trim();
  if (!deviceId) {
    return undefined;
  }
  const user = peekProcessPlayerOneAuthService()?.getUserByDeviceId(deviceId);
  return user ? { id: user.id, username: user.username } : undefined;
}

export function createPlatformUpgradeHandlers(deps: Partial<PlatformUpgradeHandlerDeps> = {}): GatewayRequestHandlers {
  const refresh = deps.refresh ?? refreshPlatformLink;
  const start = deps.start ?? requestPlatformUpgrade;
  const resolveUser = deps.resolveUser ?? resolvePlatformUpgradeActor;
  const logger = deps.log ?? log;
  return {
    [PLATFORM_UPGRADE_STATUS_METHOD]: async ({ respond }) => {
      respond(true, await refresh({ maxAgeMs: PLATFORM_LINK_FRESH_MS }));
    },

    [PLATFORM_UPGRADE_START_METHOD]: async ({ client, respond }) => {
      const user = resolveUser(client);
      const actor = formatControlPlaneActor(resolveControlPlaneActor(client));
      // The username can be an email address, so the audit line carries the
      // user's id only; the control plane records the rest.
      const who = `user=${user?.id ?? "none"} ${actor}`;
      const result = await start({ userId: user?.id, userEmail: user?.username });
      if (result.ok) {
        logger.info(`platform upgrade queued operation=${result.operationId} ${who}`);
        respond(true, { operationId: result.operationId });
        return;
      }
      logger.warn(`platform upgrade not started (${result.reason}) ${who}: ${result.message}`);
      respond(false, {
        error: `platform_upgrade_${result.reason}`,
        reason: result.reason,
        message: result.message,
        ...(result.status !== undefined ? { status: result.status } : {}),
      });
    },
  };
}

export const platformUpgradeHandlers: GatewayRequestHandlers = createPlatformUpgradeHandlers();
