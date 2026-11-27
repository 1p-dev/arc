/**
 * `harness_setup`'s check for a harness on the user's own sign-in (Antigravity CLI, plan A-1126-42): the agent's
 * computer, and the account Arc keeps for that sign-in there (`google-antigravity:<nodeId>`) as the sessions left it.
 * Arc runs nothing on the computer for it (no `agy -p`): the account is made by the first chat that runs there. What
 * the person told the setup goes on that account: the email (kept as told, `metadata.emailTold`, never checked) and a
 * status the setup saw (Google's "not eligible ... Verify your account" is `needs-verifying`).
 */

import { agySignInAccountOf, recordAgySignIn, toldEmail } from "../../acp/harness-client/antigravity/account.js";
import { type HarnessDefinition, ownSignInProviderOf } from "../../canon/harnesses/index.js";
import {
  isMachineSignInProvider,
  MACHINE_SIGN_IN_METADATA,
  type MachineSignInStatus,
  machineSignInProfileId,
} from "../../canon/machine-sign-in.js";
import { readMachine } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import type { AgentHarnessRow } from "../agent-harness/store.js";
import { loadAuthProfileStore } from "../auth-profiles/store.js";
import type { MachineSignInCredential } from "../auth-profiles/types.js";

/** What the person told the setup, to keep on the account. */
export type OwnSignInTold = { email?: string; status?: MachineSignInStatus };

/** What the check found: the computer, and the account as it stands after what was told. */
export type OwnSignInSetup = {
  computer: string;
  /** The account's id on that computer; none when the computer is no paired one. */
  profileId?: string;
  /** The computer is not one paired through Sidekick. */
  noComputer?: true;
  /** The account, when a chat there (or the setup) has made one. */
  account?: MachineSignInCredential;
  /** An email was given and is not one: it was not kept. */
  emailRefused?: true;
};

export type OwnSignInSetupDeps = {
  machine: (name: string) => MachineRecord | undefined;
  /** The account as stored now. */
  account: (nodeId: string) => MachineSignInCredential | undefined;
  /** Keeps what the person told on the account. */
  tell: (params: {
    nodeId: string;
    computerName: string;
    told: OwnSignInTold;
  }) => Promise<MachineSignInCredential | undefined>;
};

export const DEFAULT_OWN_SIGN_IN_SETUP_DEPS: OwnSignInSetupDeps = {
  machine: (name) => readMachine(name),
  account: (nodeId) => agySignInAccountOf(loadAuthProfileStore(), nodeId),
  tell: async ({ nodeId, computerName, told }) =>
    await recordAgySignIn({
      nodeId,
      computerName,
      now: Date.now(),
      change: {
        kind: "told",
        ...(told.email ? { email: told.email } : {}),
        ...(told.status ? { status: told.status } : {}),
      },
    }),
};

/**
 * The check: none for a harness that keeps no account of its own sign-in, or an agent with no computer (the account
 * check says to set one). Never throws.
 */
export async function runOwnSignInSetup(params: {
  harness: HarnessDefinition;
  row: AgentHarnessRow | undefined;
  told?: { email?: unknown; status?: MachineSignInStatus };
  deps: OwnSignInSetupDeps;
}): Promise<OwnSignInSetup | undefined> {
  const { harness, row, deps } = params;
  const provider = ownSignInProviderOf(harness.id);
  if (!provider || !isMachineSignInProvider(provider) || !row?.machine) {
    return undefined;
  }
  const machine = deps.machine(row.machine);
  if (machine?.kind !== "sidekick") {
    return { computer: row.machine, noComputer: true };
  }
  const profileId = machineSignInProfileId(machine.nodeId, provider);
  const email = params.told?.email === undefined ? undefined : toldEmail(params.told.email);
  const emailRefused = params.told?.email !== undefined && !email;
  const status = params.told?.status;
  let account: MachineSignInCredential | undefined;
  try {
    account =
      email || status
        ? await deps.tell({
            nodeId: machine.nodeId,
            computerName: machine.name,
            told: { ...(email ? { email } : {}), ...(status ? { status } : {}) },
          })
        : deps.account(machine.nodeId);
  } catch {
    account = undefined;
  }
  return {
    computer: machine.name,
    profileId,
    ...(account ? { account } : {}),
    ...(emailRefused ? { emailRefused: true as const } : {}),
  };
}

/** The email on the account, as the setup reports it: told by the person, never checked. */
export function ownSignInEmailWords(account: MachineSignInCredential | undefined): string | undefined {
  if (!account?.email) {
    return undefined;
  }
  return account.metadata?.[MACHINE_SIGN_IN_METADATA.emailTold] === "1"
    ? `${account.email} (as told, not checked)`
    : account.email;
}
