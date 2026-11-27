/**
 * `harness_setup`'s words for Antigravity CLI (its sign-in hook's `setup`, `sign-in.ts`): the one way it runs, and its
 * account check, read from the account its chats left on the agent's computer (`setup-own-sign-in.ts`).
 */

import type { AgentHarnessRow } from "../../../agents/agent-harness/store.js";
import type { MachineSignInCredential } from "../../../agents/auth-profiles/types.js";
import type { OwnSignInSetup } from "../../../agents/harnesses/setup-own-sign-in.js";
import type { HarnessSetupCheck } from "../../../agents/harnesses/setup-readiness.js";
import type { HarnessDefinition } from "../../../canon/harnesses/index.js";
import { MACHINE_SIGN_IN_METADATA } from "../../../canon/machine-sign-in.js";

/** The one way it runs, for `harness_setup`'s options. */
export function antigravitySetupOption(harness: HarnessDefinition): string {
  return `On the person's own Google sign-in, on one paired computer: installed and signed in there by hand (the ${harness.setupSkill} skill), with its agent set to run on that computer. It never goes through Arc's endpoint and never runs on this installation; its models are the ones that sign-in serves.`;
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

/**
 * A harness on the person's own sign-in: ready to try once its agent runs on a paired computer, where that sign-in is
 * made by hand. Arc keeps an account for it there (`google-antigravity:<nodeId>`) that holds no secret, made by the
 * first chat that runs there; Arc runs nothing on the computer to check the sign-in.
 */
export function antigravityAccountCheck(
  harness: HarnessDefinition,
  row: AgentHarnessRow | undefined,
  read: OwnSignInSetup | undefined,
): HarnessSetupCheck {
  if (!row?.machine) {
    return {
      id: "account",
      ok: false,
      says: `${harness.displayName} runs only on the paired computer where its own sign-in was made${row ? `, and ${row.agentId} runs on this installation` : ""}.`,
      fix: {
        by: "operator",
        step: `The operator sets the agent's computer to the paired computer where ${harness.install.binary} is installed and signed in (the ${harness.setupSkill} skill says how).`,
      },
    };
  }
  const onComputer = `${row.agentId} runs ${harness.displayName} on ${row.machine}, on the Google sign-in made there by hand`;
  if (!read) {
    return { id: "account", ok: true, says: `${onComputer}.` };
  }
  if (read.noComputer) {
    return {
      id: "account",
      ok: false,
      says: `${row.machine} is not a computer paired through Sidekick, and ${harness.displayName} runs only on one.`,
      fix: {
        by: "operator",
        step: `The operator sets the agent's computer to the paired computer where ${harness.install.binary} is installed and signed in (the ${harness.setupSkill} skill says how).`,
      },
    };
  }
  const account = read.account;
  const refused = read.emailRefused ? " The email given is not an address, so it was not kept." : "";
  if (!account) {
    // Arc runs nothing on the computer to check the sign-in: the first chat there shows it, and makes the account.
    return {
      id: "account",
      ok: true,
      says: `${onComputer}. It signs in when its first chat runs there, and Accounts then shows it as ${read.profileId}.${refused}`,
    };
  }
  const plan = account.metadata?.[MACHINE_SIGN_IN_METADATA.plan];
  const email = ownSignInEmailWords(account);
  const facts = [plan ? `plan ${plan}` : "", email ? `email ${email}` : ""].filter(Boolean).join(", ");
  const onAccounts = ` Accounts shows it as ${read.profileId}${facts ? ` (${facts})` : ""}.`;
  if (account.status === "expired") {
    return {
      id: "account",
      ok: false,
      says: `${onComputer}, and its last chat there found it signed out.${onAccounts}${refused}`,
      fix: {
        by: "agent",
        step: `Sign ${harness.install.binary} in on ${row.machine} again as the ${harness.setupSkill} skill says, then run harness_setup again with status "signed-in".`,
      },
    };
  }
  if (account.status === "needs-verifying") {
    return {
      id: "account",
      ok: false,
      says: `${onComputer}, and Google says that account is not eligible for Antigravity until it is verified.${onAccounts}${refused}`,
      fix: {
        by: "operator",
        step: `The operator verifies their Google account as Google's message says; its next chat that runs well shows it signed in.`,
      },
    };
  }
  return { id: "account", ok: true, says: `${onComputer}; it is signed in.${onAccounts}${refused}` };
}
