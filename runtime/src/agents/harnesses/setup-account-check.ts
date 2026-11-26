/**
 * The account check of a harness agent on Arc's account (`setup-readiness.ts`): whether a session would start through
 * Arc's endpoint now, read from the runtime's own decision (`harnessPoolRoutingAccount` and the endpoint's served
 * models), and when not, the one step that makes it start. The order of the steps is the order a person meets them:
 * an account first (connected on Accounts, then in the harness's list), then a model that account serves.
 *
 * A key that bills never starts a harness on its own family's models (`plan-account.ts`), so such a key is never
 * offered as the fix for that harness: offering it would raise a card whose yes still starts nothing. A harness with no
 * sign-in of its own (GitHub Copilot CLI, Gemini CLI) has no free login to keep, so for it any account starts it once
 * it is in the list, a key that bills on the operator's yes.
 */

import { type HarnessDefinition, harnessRunsOnOwnSignIn } from "../../canon/harnesses/index.js";
import { MACHINE_SIGN_IN_METADATA } from "../../canon/machine-sign-in.js";
import { curatedProviderAccount } from "../../catalog/curated-models.js";
import type { AgentHarnessRow } from "../agent-harness/store.js";
import { providerDisplayName } from "../providers/provider-issue.js";
import { type OwnSignInSetup, ownSignInEmailWords } from "./setup-own-sign-in.js";
import type { ArcAccountFacts, HarnessSetupCheck, ReadinessAddable, ReadinessListed } from "./setup-readiness.js";

const ACCOUNTS = "[Accounts](/admin/accounts)";

/** An account in words: its own name, else its id, and how it bills. */
function named(account: { profileId: string; label?: string; bills: string }): string {
  return `${account.label ?? account.profileId} (${account.bills})`;
}

/** What to connect on Accounts for a provider, in the catalogue's terms: a sign-in where a sign-in is the plan. */
function whatToConnect(provider: string): string {
  const name = providerDisplayName(provider);
  return curatedProviderAccount(provider)?.plan === "oauth"
    ? `a ${name} sign-in (your subscription)`
    : `a ${name} account`;
}

/** Whether an account could start the harness on that provider's model once it is in the list. */
function couldStart(harness: HarnessDefinition, account: { provider: string; canBill: boolean }): boolean {
  return harness.login.kind === "none" || !account.canBill || account.provider !== harness.provider;
}

/** The step that changes the model the agent runs: its own default, or the harness's rule when no agent is named. */
function modelStep(
  harness: HarnessDefinition,
  row: AgentHarnessRow | undefined,
  served: string[],
  providers: string[],
): string {
  const offer =
    served.length > 0
      ? ` Arc serves it ${served.slice(0, 6).join(", ")}${served.length > 6 ? ", ..." : ""}.`
      : providers.length > 0
        ? ` Its list's accounts serve models of ${providers.map(providerDisplayName).join(", ")}.`
        : "";
  return row
    ? `Choose its model: harness_agent_update({ agentId: "${row.agentId}", harness: { model: "<provider>/<model>" } }).${offer}`
    : `Choose ${harness.displayName}'s model: routing set_rule for scope harness:${harness.id}.${offer}`;
}

/** No account in the list can serve the provider: the listed one to fix, else one to add, else one to connect. */
function accountStep(
  harness: HarnessDefinition,
  provider: string | undefined,
  listed: ReadinessListed[],
  addable: ReadinessAddable[],
): HarnessSetupCheck["fix"] {
  const ofProvider = <T extends { provider: string }>(accounts: T[]) =>
    provider ? accounts.filter((account) => account.provider === provider) : accounts;
  const held = ofProvider(listed).filter((account) => couldStart(harness, account));
  const needsOk = held.find((account) => account.state === "needs-ok");
  if (needsOk) {
    return {
      by: "agent",
      step: `harness_pools add ${needsOk.profileId} for ${harness.id}: ${named(needsOk)} can bill, so it raises a card the operator approves.`,
    };
  }
  const parked = held.find((account) => account.state === "parked");
  if (parked) {
    return { by: "operator", step: `Turn ${named(parked)} back on, on ${ACCOUNTS}.` };
  }
  const signedOut = held.find((account) => account.state === "signed-out");
  if (signedOut) {
    return { by: "operator", step: `Sign in to ${named(signedOut)} again, on ${ACCOUNTS}.` };
  }
  const candidates = ofProvider(addable).filter((account) => couldStart(harness, account));
  if (!provider && candidates.length > 1) {
    // A harness with no model yet (OpenCode) can run on any of them, and which one fits is the person's and the
    // harness's setup skill's call (a provider's terms can keep its plan to its own tool), so the step names them all.
    const plans = candidates.filter((account) => !account.canBill);
    return {
      by: "agent",
      step: `harness_pools add one of these for ${harness.id}, as the ${harness.setupSkill} skill says: ${(plans.length > 0 ? plans : candidates).map((account) => `${account.profileId} ${named(account)}`).join("; ")}.`,
    };
  }
  const add = candidates.find((account) => !account.canBill) ?? candidates[0];
  if (add) {
    return {
      by: "agent",
      step: `harness_pools add ${add.profileId} for ${harness.id}: ${named(add)}${add.canBill ? ", which can bill, so it raises a card the operator approves" : ", which goes in at once"}.`,
    };
  }
  const connect = provider ?? harness.provider;
  return {
    by: "operator",
    step: connect
      ? `Add ${whatToConnect(connect)} on ${ACCOUNTS}.`
      : `Add an account on ${ACCOUNTS} for ${harness.displayName} to run on (any provider's).`,
  };
}

/**
 * A harness on the person's own sign-in: ready to try once its agent runs on a paired computer, where that sign-in is
 * made by hand. Arc keeps an account for it there (`google-antigravity:<nodeId>`) that holds no secret, made by the
 * first chat that runs there; Arc runs nothing on the computer to check the sign-in.
 */
function ownSignInCheck(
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

export function accountCheck(
  harness: HarnessDefinition,
  row: AgentHarnessRow | undefined,
  arc: ArcAccountFacts | { unreadable: string } | undefined,
  ownSignIn?: OwnSignInSetup,
): HarnessSetupCheck {
  // On the person's own sign-in (Antigravity CLI): the paired computer it was made on, and the account kept for it there.
  if (harnessRunsOnOwnSignIn(harness.id)) {
    return ownSignInCheck(harness, row, ownSignIn);
  }
  // Every other harness runs only through the endpoint (`canon/harnesses/harnesses.test.ts` pins that each has a route).
  if (!harness.endpoint) {
    return {
      id: "account",
      ok: false,
      says: `Arc's endpoint does not serve ${harness.displayName}'s wire, so it cannot run here.`,
    };
  }
  if (!arc || "unreadable" in arc) {
    return {
      id: "account",
      ok: false,
      says: `Its account list could not be read just now${arc ? ` (${arc.unreadable})` : ""}.`,
      fix: { by: "agent", step: "Run harness_setup again in a moment." },
    };
  }
  const usable = arc.listed.filter((account) => account.state === "ready" || account.state === "cooling");
  if (arc.route === "routes" && arc.model) {
    return {
      id: "account",
      ok: true,
      says: `Runs through Arc on ${arc.model}, from ${
        usable
          .filter((account) => account.provider === arc.provider)
          .map(named)
          .join(", ") || "its list"
      }.`,
    };
  }
  if (arc.route === "no-account" || (arc.route === "no-model" && usable.length === 0)) {
    return {
      id: "account",
      ok: false,
      says: `No account in ${harness.displayName}'s list (Admin, Harnesses) can start it${arc.provider ? ` on ${providerDisplayName(arc.provider)}'s models` : ""}.`,
      fix: accountStep(harness, arc.provider, arc.listed, arc.addable),
    };
  }
  if (!row && arc.route === "no-model") {
    return {
      id: "account",
      ok: true,
      says: `Its list can serve it: a harness agent made on ${harness.displayName} now is given the first model its list serves.`,
    };
  }
  return {
    id: "account",
    ok: false,
    says:
      arc.route === "no-model"
        ? `It has no model, and ${harness.displayName} brings none of its own.`
        : `Arc's endpoint does not serve ${row?.model ?? "its model"} from ${providerDisplayName(arc.provider ?? "")}.`,
    fix: {
      by: "agent",
      step: modelStep(harness, row, arc.served, [...new Set(usable.map((account) => account.provider))]),
    },
  };
}
