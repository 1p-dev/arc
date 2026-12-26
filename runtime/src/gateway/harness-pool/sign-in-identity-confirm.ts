/**
 * The operator confirms which account is signed in to a machine sign-in now (`harnesses.signIns.confirmIdentity`):
 * the email the last status probe on the computer saw becomes the account's identity anchor, and a drift that held its
 * starts and resumes, or the "check this account" mark, goes (`agents/harnesses/machine-sign-in-identity.ts`).
 *
 * Only the operator's own connection reaches this (the method checks `isOperatorCaller`). An agent's told email never
 * moves a checked anchor, and an agent's own word is never this confirmation. Chats started on the old account stay
 * refused on resume: they are started anew (D-1220).
 */

import type { MachineSignInCredential } from "../../agents/auth-profiles/types.js";
import { recordMachineSignIn } from "../../agents/harnesses/machine-sign-in-account.js";
import { ownSignInProviderOf } from "../../canon/harnesses/index.js";
import { MACHINE_SIGN_IN_METADATA } from "../../canon/machine-sign-in.js";
import { readMachine } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import { homeOfSignInStore } from "./sign-in-home-store.js";

export type ConfirmSignInIdentityResult =
  | { ok: true; email: string }
  | {
      ok: false;
      code: "invalid_harness" | "invalid_store" | "machine_not_found" | "machine_not_sidekick" | "nothing_seen";
      message: string;
    };

export type ConfirmSignInIdentityDeps = {
  readMachine?: (name: string) => MachineRecord | undefined;
  record?: typeof recordMachineSignIn;
  now?: () => number;
};

export async function confirmSignInIdentity(
  params: { harness: string; machine: string; storeId: string },
  deps: ConfirmSignInIdentityDeps = {},
): Promise<ConfirmSignInIdentityResult> {
  const harness = params.harness.trim().toLowerCase();
  const provider = ownSignInProviderOf(harness);
  if (!provider) {
    return { ok: false, code: "invalid_harness", message: `Harness "${harness}" keeps no sign-in on a computer.` };
  }
  const storeId = params.storeId.trim().toLowerCase();
  const home = homeOfSignInStore(storeId);
  if (home === undefined && storeId !== "default" && storeId !== "file") {
    return { ok: false, code: "invalid_store", message: `Unknown sign-in store "${storeId}".` };
  }
  const machine = (deps.readMachine ?? readMachine)(params.machine.trim().toLowerCase());
  if (!machine) {
    return { ok: false, code: "machine_not_found", message: `There is no machine called ${params.machine}.` };
  }
  if (machine.kind !== "sidekick" || !machine.nodeId) {
    return {
      ok: false,
      code: "machine_not_sidekick",
      message: `Machine ${machine.name} is not a paired Sidekick computer.`,
    };
  }
  const account: MachineSignInCredential | undefined = await (deps.record ?? recordMachineSignIn)({
    provider,
    nodeId: machine.nodeId,
    ...(home ? { home } : {}),
    now: (deps.now ?? Date.now)(),
    change: { kind: "confirmed" },
  });
  const seen = account?.metadata?.[MACHINE_SIGN_IN_METADATA.seenEmail];
  if (!account || !seen || account.email !== seen || account.metadata?.[MACHINE_SIGN_IN_METADATA.identityDriftAt]) {
    return {
      ok: false,
      code: "nothing_seen",
      message: `No status read on ${machine.name} has shown who is signed in there yet: refresh its sign-in status first, then confirm.`,
    };
  }
  return { ok: true, email: seen };
}
