/**
 * The person behind a gateway connection, one answer for every reader (`instance.overview`, the platform upgrade,
 * phone notifications).
 *
 * A connection that signed in with an instance token names its person outright: the token's `sub`, which the web
 * sign-in keys the same person's user on (`signInPlatformTokenUser` puts them in the roster at connect). Any other
 * connection is the person whose browser session is bound to its device. Undefined is a normal answer: a CLI or a
 * shared-token client carries no sign-in, and a computer paired as a node names a device, not a person.
 */

import type { PlatformTokenClaims } from "./platform-token.js";
import { peekProcessPlayerOneAuthService } from "./player-one-auth-process.js";
import type { PlayerOneAuthUser } from "./player-one-auth-service.js";
import type { GatewayClient } from "./server-methods/types.js";

export function connectionUser(client: GatewayClient | null | undefined): PlayerOneAuthUser | undefined {
  const softwareActor = client?.internal?.platformCaller?.actor;
  if (softwareActor) {
    return {
      id: softwareActor,
      username: softwareActor,
      role: "software",
      createdAt: "",
      isSeedUser: false,
    };
  }
  const auth = peekProcessPlayerOneAuthService();
  const subject = client?.internal?.platformToken?.subject;
  if (subject) {
    return auth?.getUser?.(subject) ?? undefined;
  }
  const deviceId = client?.connect?.device?.id?.trim();
  return (deviceId && auth?.getUserByDeviceId?.(deviceId)) || undefined;
}

/** The person whose browser session is bound to this device, by user id, or undefined. */
export function deviceSessionUserId(deviceId: string): string | undefined {
  return peekProcessPlayerOneAuthService()?.getUserByDeviceId(deviceId)?.id;
}

/**
 * Sign in the person an instance token names, the way the web sign-in does it: keyed on `sub`, the role read from
 * `app_role`, the record brought up to date every time. Null when the instance has no auth service or the subject
 * names a password account, which is a sign-in refused rather than an account taken over.
 */
export function signInPlatformTokenUser(claims: PlatformTokenClaims): PlayerOneAuthUser | null {
  return (
    peekProcessPlayerOneAuthService()?.upsertPlatformUser({
      sub: claims.subject,
      email: claims.email,
      name: claims.name,
      appRole: claims.appRole,
    }) ?? null
  );
}
