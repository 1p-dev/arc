/**
 * The sign-in and usage hook of each harness on the person's own sign-in on a paired computer (`HarnessSignIn`,
 * `types.ts`), one per harness whose definition's login is `own-sign-in-on-machine`. Shared code reaches a harness's
 * sign-in only through `harnessSignIn(id)`, so the next such harness adds its hook here and no branch anywhere else.
 *
 * Kept apart from `behaviour.ts`: a hook reaches the account store, the machines and the agents' rows, which the
 * modules that read a harness's endpoint settings never need.
 */

import { ANTIGRAVITY_SIGN_IN } from "../../acp/harness-client/antigravity/sign-in.js";
import { harnessIdOf, type HarnessId } from "../../canon/harnesses/index.js";
import type { HarnessSignIn } from "./types.js";

const SIGN_INS: Readonly<Partial<Record<HarnessId, HarnessSignIn>>> = {
  antigravity: ANTIGRAVITY_SIGN_IN,
};

/** The sign-in hook of the harness a routing name names, however it is cased; none for a harness that has none. */
export function harnessSignIn(value: string | undefined): HarnessSignIn | undefined {
  const id = harnessIdOf(value);
  return id ? SIGN_INS[id] : undefined;
}

/** Every harness's sign-in hook, with its id: for what reads all of them (the usage entries). */
export function harnessSignIns(): Array<[HarnessId, HarnessSignIn]> {
  return Object.entries(SIGN_INS) as Array<[HarnessId, HarnessSignIn]>;
}
