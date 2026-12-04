/**
 * Whether this gateway takes devices signed in to the Player One platform (`platform-token.ts`): the setting
 * `gateway.auth.platformDeviceSignIn`, and what it comes to on this install.
 *
 * - Unset, it follows sign-in with Player One: on when the install has it configured (a hosted instance), off when not
 *   (self-hosted Arc).
 * - `false` turns it off on an install that has sign-in with Player One: instance tokens are refused, gateway-status
 *   says `signIn.platformToken: false`, and every device pairs the old way, approved by a person.
 * - `true` without sign-in with Player One stays off: there is no issuer whose keys a token could be checked against.
 *
 * Pairing is untouched either way: a device that never sent an instance token pairs and reconnects as it always did.
 * Read at start, so a change takes effect when the gateway restarts (every `gateway.*` change restarts it).
 */

export type PlatformDeviceSignIn = {
  enabled: boolean;
  /** `default` when the setting is unset and the answer follows sign-in with Player One. */
  source: "default" | "config";
  /** Set to true where it cannot be: sign-in with Player One is not configured. */
  unavailable?: boolean;
};

export function resolvePlatformDeviceSignIn(params: {
  /** `gateway.auth.platformDeviceSignIn` as configured. */
  configured: boolean | undefined;
  /** Whether sign-in with Player One is configured on this install. */
  playerOneSignIn: boolean;
}): PlatformDeviceSignIn {
  if (params.configured === undefined) {
    return { enabled: params.playerOneSignIn, source: "default" };
  }
  if (params.configured && !params.playerOneSignIn) {
    return { enabled: false, source: "config", unavailable: true };
  }
  return { enabled: params.configured, source: "config" };
}
