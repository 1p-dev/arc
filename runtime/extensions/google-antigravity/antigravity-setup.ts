/**
 * `harness_setup`'s words for Antigravity CLI (its sign-in hook's `setupOption` and `checkAccount`): the one way it
 * runs, and its account check, read from the account its chats left on the agent's computer.
 */

import {
  MACHINE_SIGN_IN_METADATA,
  parseMachineSignInPlanAt,
  type HarnessDefinition,
  type MachineSignInCredential,
  type ProviderHarnessSignInSetupCheck,
  type ProviderHarnessSignInSetupRead,
} from "player-one/plugin-sdk/provider-sign-in";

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
 * made by hand. Arc keeps an account for it there (`google-antigravity:<nodeId>`, `~<home>` after it for an agent with a
 * sign-in home of its own) that holds no secret. For the account's own home it is made by the first chat that runs there,
 * and Arc runs nothing on the computer to check the sign-in; a sign-in home's is made by setup, from `agy login
 * --status` run in that home.
 */
export function antigravityAccountCheck(
  harness: HarnessDefinition,
  row: { agentId: string; machine?: string | null } | undefined,
  read: ProviderHarnessSignInSetupRead | undefined,
): ProviderHarnessSignInSetupCheck {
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
  if (!account && read.home) {
    // Setup probed the home and found no sign-in there (or the computer did not answer): without an account its agent
    // is refused all work but a person's own chat, so it is not ready.
    return {
      id: "account",
      ok: false,
      says: `${onComputer}, in its sign-in home ~/${read.home}. Setup did not find that home signed in, or ${row.machine} did not answer, so Arc keeps no account for it yet (${read.profileId}).${refused}`,
      fix: {
        by: "operator",
        step: `The operator signs ${harness.install.binary} in on ${row.machine} in ~/${read.home} (the Machines tab's sign-in for that home, or the ${harness.setupSkill} skill), with ${row.machine} connected, then runs harness_setup again.`,
      },
    };
  }
  if (!account) {
    // Arc runs nothing on the computer to check the sign-in: the first chat there shows it, and makes the account.
    return {
      id: "account",
      ok: true,
      says: `${onComputer}. It signs in when its first chat runs there, and Accounts then shows it as ${read.profileId}.${refused}`,
    };
  }
  const plan = account.metadata?.[MACHINE_SIGN_IN_METADATA.plan];
  const planAt = plan ? parseMachineSignInPlanAt(account.metadata) : undefined;
  const email = ownSignInEmailWords(account);
  const planFact = plan
    ? `plan ${plan}${planAt !== undefined ? ` (last read ${new Date(planAt).toISOString()})` : ""}`
    : "";
  const facts = [planFact, email ? `email ${email}` : ""].filter(Boolean).join(", ");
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
