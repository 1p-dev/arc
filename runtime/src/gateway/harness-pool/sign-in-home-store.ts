/**
 * A sign-in home as a sign-in store on its computer (T-1215): an agent's own folder under the account's home, which its
 * CLI runs in (`agent_harness.sign_in_home`). It is the POSIX default store moved into that folder, so the probe, the
 * re-auth and the Machines tab treat it as one more store there, `home:<name>`, beside the account's own `default`.
 * Its runs take the home's environment (`acp/harness-client/place/sign-in-home-env.ts`), never a variable of the store.
 */

import type { HarnessMachineSignInStoreSpec } from "../../canon/harnesses/index.js";
import { isMachineSignInHome } from "../../canon/machine-sign-in.js";

const PREFIX = "home:";

/** The store of the sign-in home `home` (`home:<name>`), labelled with where it is. */
export function signInHomeStore(home: string): HarnessMachineSignInStoreSpec {
  return {
    storeId: `${PREFIX}${home}`,
    storeKind: "default-posix",
    isolated: true,
    reauthAllowed: true,
    label: `Home ~/${home}`,
    env: {},
  };
}

/** The home a store id names, or undefined for the account's own stores and anything that is no home's. */
export function homeOfSignInStore(storeId: string | undefined): string | undefined {
  if (typeof storeId !== "string" || !storeId.startsWith(PREFIX)) {
    return undefined;
  }
  const home = storeId.slice(PREFIX.length);
  return isMachineSignInHome(home) ? home : undefined;
}
