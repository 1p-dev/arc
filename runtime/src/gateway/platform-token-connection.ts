/**
 * What a connection that signed in with an instance token carries for its life: the person and the device the token
 * named, and the clock its token runs on. A renewal (`auth.renew`) moves the clock to the new token's `exp`; when it
 * runs out, the connection is closed (`PLATFORM_TOKEN_EXPIRED_CLOSE_CODE`) and the phone exchanges again and
 * reconnects. The deadline is `exp` plus the skew the check allows (`platformTokenDeadlineMs`), so a token is never
 * live for the check and dead for the connection.
 */

import { platformTokenDeadlineMs, type PlatformTokenClaims } from "./platform-token.js";

/** `setTimeout` takes at most a signed 32-bit delay; a longer one fires at once, so a far deadline is waited in steps. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export type PlatformTokenConnection = {
  /** The person, `sub`: the user id the web sign-in keys this person on. */
  readonly subject: string;
  /** The device on the platform, `device_id`. */
  readonly deviceId: string;
  /** `exp` of the token the connection last showed, epoch milliseconds. */
  expiresAtMs(): number;
  /** A renewal's token: the connection now lives until its `exp`. */
  renew(expiresAtMs: number): void;
  /** The socket closed: the clock stops. */
  end(): void;
};

export function openPlatformTokenConnection(params: {
  claims: Pick<PlatformTokenClaims, "subject" | "deviceId" | "expiresAtMs">;
  onExpired: () => void;
  now?: () => number;
}): PlatformTokenConnection {
  const now = params.now ?? Date.now;
  let expiresAtMs = params.claims.expiresAtMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;

  const check = () => {
    timer = undefined;
    if (ended) {
      return;
    }
    if (now() >= platformTokenDeadlineMs(expiresAtMs)) {
      ended = true;
      params.onExpired();
      return;
    }
    arm();
  };
  // Always through the timer, never inline: the caller is still building the connection when this first runs.
  const arm = () => {
    if (timer) {
      clearTimeout(timer);
    }
    const remainingMs = Math.max(0, platformTokenDeadlineMs(expiresAtMs) - now());
    timer = setTimeout(check, Math.min(remainingMs, MAX_TIMER_DELAY_MS));
    timer.unref?.();
  };
  arm();

  return {
    subject: params.claims.subject,
    deviceId: params.claims.deviceId,
    expiresAtMs: () => expiresAtMs,
    renew(next) {
      if (ended) {
        return;
      }
      expiresAtMs = next;
      arm();
    },
    end() {
      ended = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}

type LiveConnection = {
  connect: { role?: string; device?: { id: string } };
  internal?: { platformToken?: unknown };
};

/**
 * The role whose device token a closing connection takes with it (`retirePlatformDeviceToken`), or null: it signed in
 * with an instance token, and no other connection of the same device in the same role is still live. Every role: the
 * operator token a phone uses for the HTTP routes, and the node token its hello-ok handed it as a node, which would
 * otherwise open a node connection on its own once instance tokens are no longer taken. A phone reconnecting opens its
 * new socket before the old one closes, so the old close must leave the token the new one holds.
 */
export function closeRetiresPlatformDeviceToken(
  closing: LiveConnection,
  live: Iterable<LiveConnection>,
): string | null {
  const deviceId = closing.connect.device?.id;
  if (!closing.internal?.platformToken || !deviceId) {
    return null;
  }
  const role = closing.connect.role ?? "operator";
  for (const other of live) {
    if (other !== closing && other.connect.device?.id === deviceId && (other.connect.role ?? "operator") === role) {
      return null;
    }
  }
  return role;
}
