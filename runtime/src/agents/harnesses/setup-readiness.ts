/**
 * Whether a harness agent works now, and if not what is missing and who sets it: the answer `harness_setup` gives, so
 * that an agent setting a harness up for the operator ends with it working rather than with a list of pages (Frank,
 * 22 Nov 2026: "make sure all switches, routing etc is correct for default, and any toggles are set.. so there's not
 * 100 places for people to go before its working for them").
 *
 * A pure decision over facts gathered elsewhere (`setup-readiness-read.ts`). Each check names who fixes it: an agent,
 * with the tool that does it, or the operator, whose steps are signing in on Accounts, turning an account on, and
 * widening what they restricted. The account check reads the runtime's own route decision for the agent's model
 * (`gateway/harness-pool/plan-account.ts`), so what it says is what a start would do.
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import type { HarnessRoutingAccount } from "../../gateway/harness-pool/plan-account.js";
import type { AgentHarnessRow } from "../agent-harness/store.js";
import { providerDisplayName } from "../providers/provider-issue.js";
import type { HarnessCliState } from "./cli-install.js";
import { accountCheck } from "./setup-account-check.js";

export type HarnessSetupCheckId = "cli" | "acp" | "allowed" | "agent" | "account";

/** Who makes a check right: an agent with the tool named, or the operator. */
export type HarnessSetupFix = { by: "agent" | "operator"; step: string };

export type HarnessSetupCheck = { id: HarnessSetupCheckId; ok: boolean; says: string; fix?: HarnessSetupFix };

/** A listed account as the check reads it (the Admin Harnesses page's row). */
export type ReadinessListed = {
  profileId: string;
  provider: string;
  label?: string;
  bills: string;
  canBill: boolean;
  state: "ready" | "cooling" | "parked" | "signed-out" | "needs-ok";
};

/** A connected account not in the list, which could go in. */
export type ReadinessAddable = { profileId: string; provider: string; label?: string; bills: string; canBill: boolean };

/** What Arc's account looks like for the agent's model, read as a start reads it. */
export type ArcAccountFacts = {
  route: HarnessRoutingAccount;
  /** The provider the agent's model comes from; none for a harness with no model and no provider (OpenCode). */
  provider?: string;
  /** The model a session would start on, when the endpoint serves it. */
  model?: string;
  /** The models the endpoint serves from that provider. */
  served: string[];
  listed: ReadinessListed[];
  addable: ReadinessAddable[];
};

/** The harness's own login as setup sees it: connected, not connected, or invisible (a native login). */
export type OwnLoginFacts = { connected: boolean | null; step?: string };

export type HarnessReadinessFacts = {
  harness: HarnessDefinition;
  cli: HarnessCliState;
  allowed: boolean;
  /** The harness agent checked, or the id asked for that is not one on this harness. */
  agent: { row: AgentHarnessRow } | { missing: string | undefined };
  arc?: ArcAccountFacts | { unreadable: string };
  own: OwnLoginFacts;
};

export type HarnessReadiness = { ready: boolean; checks: HarnessSetupCheck[]; nextStep?: HarnessSetupFix };

const ACCOUNTS = "[Accounts](/admin/accounts)";

function cliCheck(harness: HarnessDefinition, cli: HarnessCliState): HarnessSetupCheck {
  if (!cli.needed) {
    return {
      id: "cli",
      ok: true,
      says: `${harness.displayName}'s sessions run the copy its adapter fetches, so its CLI is not needed${cli.path ? ` (one is at ${cli.path})` : ""}.`,
    };
  }
  if ("held" in cli && cli.held === "not-pinned") {
    // No retry changes this, so the fix never says to run setup again (re-review of lane R, 2).
    return {
      id: "cli",
      ok: false,
      says: `${harness.install.binary} is not installed, and Arc installs it only at a version its definition pins, which ${harness.displayName}'s does not.`,
      fix: {
        by: "agent",
        step: `Its version is not pinned in Arc, so Arc does not install it: the ${harness.setupSkill} skill says how to install it by hand.`,
      },
    };
  }
  if ("held" in cli) {
    return {
      id: "cli",
      ok: false,
      says: `${harness.install.binary} is not installed, and Arc installs nothing for a harness this installation does not allow.`,
    };
  }
  if ("error" in cli) {
    return {
      id: "cli",
      ok: false,
      says: cli.error,
      fix: {
        by: "agent",
        step: `Run harness_setup again in a few minutes; if it fails the same way, tell the operator what it says.`,
      },
    };
  }
  return {
    id: "cli",
    ok: true,
    says: `${harness.install.binary} is ${cli.installed === "now" ? "installed now" : "installed"} at ${cli.path}.`,
  };
}

function agentCheck(harness: HarnessDefinition, agent: HarnessReadinessFacts["agent"]): HarnessSetupCheck {
  if ("row" in agent) {
    const { row } = agent;
    return {
      id: "agent",
      ok: true,
      says: `${row.agentId} runs ${harness.displayName} on ${row.account === "arc" ? "Arc's account" : "its own login"}, model ${row.model ?? "automatic"}.`,
    };
  }
  return {
    id: "agent",
    ok: false,
    says: agent.missing
      ? `${agent.missing} is not a harness agent on ${harness.displayName}.`
      : `No harness agent runs ${harness.displayName} yet.`,
    fix: {
      by: "agent",
      step: `Make one: agent_create with harness: { name: "${harness.id}" } and an id of its own, such as "${harness.id}-code": the harness's own id, "${harness.id}", is reserved.`,
    },
  };
}

/** The harness's own login, by how it signs in. */
export function ownLoginCheck(harness: HarnessDefinition, own: OwnLoginFacts): HarnessSetupCheck {
  const provider = providerDisplayName(harness.provider ?? harness.displayName);
  switch (harness.login.kind) {
    case "canonical-oauth":
      return own.connected
        ? { id: "account", ok: true, says: `Its own login is your ${provider} sign-in, projected into it.` }
        : {
            id: "account",
            ok: false,
            says: `Its own login is the ${provider} sign-in on Accounts, and none is connected.`,
            fix: { by: "operator", step: `Sign in to ${provider} on ${ACCOUNTS}.` },
          };
    case "native-login":
      return {
        id: "account",
        ok: true,
        says: `Its own login is in its own home, which Arc cannot see: the test session shows whether it works.`,
      };
    case "none":
      // Never asked: such a harness is always on Arc's account (`decideHarnessReadiness`).
      return {
        id: "account",
        ok: false,
        says: `${harness.displayName} has no sign-in of its own in Arc: it runs only through Arc's endpoint, on an account of its list.`,
      };
  }
}

export function decideHarnessReadiness(facts: HarnessReadinessFacts): HarnessReadiness {
  const { harness } = facts;
  const row = "row" in facts.agent ? facts.agent.row : undefined;
  const checks: HarnessSetupCheck[] = [
    { id: "acp", ok: true, says: "ACP is on." },
    facts.allowed
      ? { id: "allowed", ok: true, says: `${harness.displayName} is allowed on this installation.` }
      : {
          id: "allowed",
          ok: false,
          says: `This installation allows only the harnesses its ACP settings name (allowed agents), and ${harness.id} is not one.`,
          fix: {
            by: "operator",
            step: `The operator adds ${harness.id} to the allowed agents in the ACP settings, or empties that list.`,
          },
        },
    // The CLI after the allowed list: a harness the operator has not allowed is not installed, and its fix is theirs.
    cliCheck(harness, facts.cli),
    // The account before the agent: an account is the operator's one step, so the agent asks for it first, and a
    // harness agent made once its list holds an account is given the first model that account serves.
    // A harness with no sign-in of its own (GitHub Copilot CLI, Gemini CLI) is always on Arc's account.
    harness.login.kind !== "none" && (row?.account ?? (harness.endpoint ? "arc" : "own")) === "own"
      ? ownLoginCheck(harness, facts.own)
      : accountCheck(harness, row, facts.arc),
    agentCheck(harness, facts.agent),
  ];
  const failing = checks.find((check) => !check.ok);
  return { ready: !failing, checks, ...(failing?.fix ? { nextStep: failing.fix } : {}) };
}
