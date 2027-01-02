/**
 * `harness_setup`'s check for a harness on the user's own sign-in (Antigravity CLI, plan A-1126-42): the agent's
 * computer, and the account Arc keeps for that sign-in there (`google-antigravity:<nodeId>`, `~<home>` after it for an
 * agent with a sign-in home of its own) as the sessions left it.
 * For the account's own home Arc runs nothing on the computer (no `agy -p`): the account is made by the first chat that
 * runs there. For a sign-in home of the agent's own, setup runs the CLI's `login --status` there with that home's
 * environment and, when it answers signed in, records the home's account at once, so a new home is not refused as
 * "agent use off" for want of an account before its first chat (its switch starts as the computer's own,
 * `machine-sign-in-account.ts`). What the person told the setup goes on that account: the email (kept as told,
 * `metadata.emailTold`, never checked) and a status the setup saw (Google's "not eligible ... Verify your account" is
 * `needs-verifying`).
 */

import type { HarnessDefinition, HarnessId } from "../../canon/harnesses/index.js";
import {
  type MachineSignInProvider,
  type MachineSignInStatus,
  type MachineSignInTarget,
  machineSignInProfileId,
} from "../../canon/machine-sign-in.js";
import { readMachine } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import type { AgentHarnessRow } from "../agent-harness/store.js";
import type { MachineSignInCredential } from "../auth-profiles/types.js";
import { recordMachineSignIn, toldEmail } from "./machine-sign-in-account.js";
import { harnessSignIn } from "./sign-in.js";

/** What the person told the setup, to keep on the account. */
export type OwnSignInTold = { email?: string; status?: MachineSignInStatus };

/** What the check found: the computer, and the account as it stands after what was told. */
export type OwnSignInSetup = {
  computer: string;
  /** The agent's sign-in home on the computer, which setup probed; none for the account's own home. */
  home?: string;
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
  account: (target: MachineSignInTarget, harness: HarnessId) => MachineSignInCredential | undefined;
  /** Keeps what the person told on the account. */
  tell: (params: {
    harness: HarnessId;
    nodeId: string;
    home?: string;
    computerName: string;
    told: OwnSignInTold;
  }) => Promise<MachineSignInCredential | undefined>;
  /**
   * `login --status` in a sign-in home on the computer; undefined when it could not be answered. Given by the tool
   * (`tools/harness-setup.ts`), never here: the probe is the gateway's, and this file is in the plugin SDK's type graph
   * (through `harnesses/types.ts`), which must not reach it. Without it, nothing is probed or recorded.
   */
  probeHome?: (params: {
    harness: HarnessId;
    machineName: string;
    nodeId: string;
    home: string;
  }) => Promise<{ signedIn: boolean; email: string | null; readAt: number } | undefined>;
  /** Records the home's account as the probe saw it, signed in, with when that read began (`readAt`). */
  recordProbed: (params: {
    provider: MachineSignInProvider;
    nodeId: string;
    home: string;
    computerName: string;
    email?: string;
    readAt: number;
  }) => Promise<MachineSignInCredential | undefined>;
};

export const DEFAULT_OWN_SIGN_IN_SETUP_DEPS: OwnSignInSetupDeps = {
  machine: (name) => readMachine(name),
  account: (target, harness) => harnessSignIn(harness)?.account(target),
  tell: async ({ harness, ...params }) => await harnessSignIn(harness)?.tell(params),
  // An answer read before the sign-in was made again is not taken for it, however late setup records it.
  recordProbed: async ({ email, readAt, ...params }) =>
    await recordMachineSignIn({
      ...params,
      now: Date.now(),
      change: { kind: "probed", begunAt: readAt, ...(email ? { email } : {}) },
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
  const provider = harnessSignIn(harness.id)?.provider;
  if (!provider || !row?.machine) {
    return undefined;
  }
  const machine = deps.machine(row.machine);
  if (machine?.kind !== "sidekick") {
    return { computer: row.machine, noComputer: true };
  }
  const home = row.signInHome || undefined;
  const profileId = machineSignInProfileId(machine.nodeId, provider, home);
  const email = params.told?.email === undefined ? undefined : toldEmail(params.told.email);
  const emailRefused = params.told?.email !== undefined && !email;
  const status = params.told?.status;
  let account: MachineSignInCredential | undefined;
  if (home && deps.probeHome) {
    try {
      const probed = await deps.probeHome({
        harness: harness.id,
        machineName: machine.name,
        nodeId: machine.nodeId,
        home,
      });
      // Only a home that answered signed in gets an account: offline, unanswered or signed out writes nothing.
      if (probed?.signedIn) {
        account = await deps.recordProbed({
          provider,
          nodeId: machine.nodeId,
          home,
          computerName: machine.name,
          ...(probed.email ? { email: probed.email } : {}),
          readAt: probed.readAt,
        });
      }
    } catch {
      account = undefined;
    }
  }
  try {
    account =
      email || status
        ? await deps.tell({
            harness: harness.id,
            nodeId: machine.nodeId,
            ...(home ? { home } : {}),
            computerName: machine.name,
            told: { ...(email ? { email } : {}), ...(status ? { status } : {}) },
          })
        : (account ?? deps.account({ nodeId: machine.nodeId, ...(home ? { home } : {}) }, harness.id));
  } catch {
    account = undefined;
  }
  return {
    computer: machine.name,
    ...(home ? { home } : {}),
    profileId,
    ...(account ? { account } : {}),
    ...(emailRefused ? { emailRefused: true as const } : {}),
  };
}
