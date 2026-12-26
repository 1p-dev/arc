/**
 * The start's identity recheck of a restored machine sign-in, as a slot the gateway fills at start: the probe module
 * (`machine-sign-in-probe.ts`, `recheckSignInIdentity`) binds it with its live node registry, so the start path reads
 * it here without importing the probe and the Sidekick graph behind it. Unbound (a test or minimal gateway), every
 * recheck is `unreachable`, which refuses the start rather than letting an unchecked account run. Imports nothing.
 */

export type SignInIdentityRecheckTarget = { harness: string; machineName: string; nodeId: string; home?: string };

export type SignInIdentityRecheck = (target: SignInIdentityRecheckTarget) => Promise<"checked" | "unreachable">;

let bound: SignInIdentityRecheck | undefined;

/** Binds the recheck, and answers its unbinding. */
export function bindSignInIdentityRecheck(recheck: SignInIdentityRecheck): () => void {
  bound = recheck;
  return () => {
    if (bound === recheck) {
      bound = undefined;
    }
  };
}

/** Rechecks the sign-in through the bound probe; `unreachable` when none is bound. Never throws. */
export async function recheckBoundSignInIdentity(
  target: SignInIdentityRecheckTarget,
): Promise<"checked" | "unreachable"> {
  try {
    return bound ? await bound(target) : "unreachable";
  } catch {
    return "unreachable";
  }
}
