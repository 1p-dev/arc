/**
 * The account check of a harness agent on Arc's account (`setup-readiness.ts`): whether a session would start through
 * Arc's endpoint now, read from the runtime's own decision (`harnessPoolRoutingAccount` and the endpoint's served
 * models), and when not, the one step that makes it start. The order of the steps is the order a person meets them:
 * an account first (connected on Accounts, then in the harness's list), then a model that account serves.
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { curatedProviderAccount } from "../../catalog/curated-models.js";
import type { AgentHarnessRow } from "../agent-harness/store.js";
import { providerDisplayName } from "../providers/provider-issue.js";
import { providerHasSignIn } from "./setup-options.js";
import type { OwnSignInSetup } from "./setup-own-sign-in.js";
import type { ArcAccountFacts, HarnessSetupCheck, ReadinessAddable, ReadinessListed } from "./setup-readiness.js";
import { harnessSignIn } from "./sign-in.js";

const ACCOUNTS = "[Accounts](/admin/accounts)";

/** An account in words: its own name, else its id, and how it bills. */
function named(account: { profileId: string; label?: string; bills: string }): string {
  return `${account.label ?? account.profileId} (${account.bills})`;
}

/** What to connect on Accounts for a provider: a sign-in only where this installation actually offers one. */
function whatToConnect(provider: string, hasSignIn: boolean, fallback?: string): string {
  const name = providerDisplayName(provider);
  const alt = fallback ? ` or ${providerDisplayName(fallback).replace(/\s+API$/u, "")} API key` : "";
  return curatedProviderAccount(provider)?.plan === "oauth"
    ? hasSignIn
      ? `a ${name} sign-in (your subscription) or API key`
      : `a ${name} API key`
    : `a ${name} account${alt}`;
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
  canSignIn: (provider: string) => boolean,
): HarnessSetupCheck["fix"] {
  const own = (p: string) => p === harness.provider || p === harness.fallbackProvider;
  const match = (p: string) => p === provider || (provider === harness.provider && own(p));
  const ofProvider = <T extends { provider: string }>(accounts: T[]) =>
    provider ? accounts.filter((account) => match(account.provider)) : accounts;
  const held = ofProvider(listed);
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
  const onlyWhenPicked = held.find((account) => account.state === "only-when-picked");
  if (onlyWhenPicked) {
    return {
      by: "operator",
      step: `Switch Chat on for ${named(onlyWhenPicked)} in its Used for panel, on ${ACCOUNTS}: it is used only when picked.`,
    };
  }
  const candidates = ofProvider(addable);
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
    if (add.canBill && own(add.provider)) {
      return {
        by: "operator",
        step: `Switch Chat on for ${named(add)} in its Used for panel, on ${ACCOUNTS} (a key that is on joins by itself). If Chat is already on, it was taken out of the list: harness_pools add ${add.profileId} for ${harness.id}.`,
      };
    }
    return {
      by: "agent",
      step: `harness_pools add ${add.profileId} for ${harness.id}: ${named(add)}${add.canBill ? ", which can bill, so it raises a card the operator approves" : ", which goes in at once"}.`,
    };
  }
  const connect = provider ?? harness.provider;
  const fallback = connect === harness.provider ? harness.fallbackProvider : undefined;
  return {
    by: "operator",
    step: connect
      ? `Add ${whatToConnect(connect, canSignIn(connect), fallback)} on ${ACCOUNTS}.`
      : `Add an account on ${ACCOUNTS} for ${harness.displayName} to run on (any provider's).`,
  };
}

export function accountCheck(
  harness: HarnessDefinition,
  row: AgentHarnessRow | undefined,
  arc: ArcAccountFacts | { unreadable: string } | undefined,
  ownSignIn?: OwnSignInSetup,
  canSignIn: (provider: string) => boolean = providerHasSignIn,
): HarnessSetupCheck {
  // On the person's own sign-in: the paired computer it was made on, and the account kept for it there, in its hook's words.
  const signIn = harnessSignIn(harness.id);
  if (signIn) {
    return signIn.setup.accountCheck(harness, row, ownSignIn);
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
  if (
    arc.route === "no-account" ||
    arc.route === "only-when-picked" ||
    (arc.route === "no-model" && usable.length === 0)
  ) {
    return {
      id: "account",
      ok: false,
      says: `No account in ${harness.displayName}'s list (Admin, Harnesses) can start it${arc.provider ? ` on ${providerDisplayName(arc.provider)}'s models` : ""}.`,
      fix: accountStep(harness, arc.provider, arc.listed, arc.addable, canSignIn),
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
