/**
 * The process's instance-token check, or nothing on a self-hosted gateway.
 *
 * The gateway sets it at start from the same Player One sign-in client the login page uses
 * (`server-runtime-state.ts`), so a gateway takes instance tokens exactly when sign-in with Player One is configured,
 * and clears it when that state is torn down. The connect handshake and `auth.renew` read it here rather than having
 * it threaded through the socket plumbing, as `player-one-auth-process.ts` does for the auth service.
 */
import type { PlatformTokenVerifier } from "./platform-token.js";

let processVerifier: PlatformTokenVerifier | undefined;

export function setProcessPlatformTokenVerifier(verifier: PlatformTokenVerifier | null | undefined): void {
  processVerifier = verifier ?? undefined;
}

/** The check, when this gateway takes instance tokens; undefined on a self-hosted gateway. */
export function peekProcessPlatformTokenVerifier(): PlatformTokenVerifier | undefined {
  return processVerifier;
}
