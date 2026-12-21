/**
 * Forget a sign-in home (`home:<name>`) Arc keeps on a paired computer: its account (`<provider>:<nodeId>~<home>`)
 * leaves the store through `deleteAuthProfile`, and the store's own reconcile drops its switches, rest and parking with
 * it, so a home added again starts on its defaults. It is no longer listed, probed or read for quota.
 *
 * Refused while anything still uses the home, naming each user and what to do about it, to whoever asked (Frank,
 * D-1221-refuse-and-name-the-fix-dont-silently-move: "The operator should be told to move the project, or the agent
 * trying to do it ... dont try and automate it"): an agent whose row runs in it, a session open on it now, or anything
 * else that names its account (`findAccountReferences`, the same places a removal's clean-up rewrites): any routing
 * chain (a named list, a rule, the default), another harness agent's allowed or chosen model, a pool's account order or
 * sign-in list (a pool whose list cannot be read counts), or a migration redirect. Nothing is unlisted, moved or ended
 * for them, and no other home takes its place. The delete then runs with `afterwards: "report"`, so a reference that
 * appeared after the check is never rewritten either: it is logged, and stays dangling, which fails closed.
 *
 * Nothing on the computer is touched: the folder and the CLI's sign-in in it stay where they are, and nothing is copied
 * anywhere. Removing the home from the last pool is not this: a pool membership never disconnects a login.
 */

import { listAgentHarnesses, type AgentHarnessRow } from "../../agents/agent-harness/store.js";
import { isMachineSignInCredential } from "../../agents/auth-profiles/machine-sign-in-credential.js";
import { deleteAuthProfile } from "../../agents/auth-profiles/profiles.js";
import { loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
  type AccountReferenceReads,
  findAccountReferences,
  LIVE_ACCOUNT_REFERENCE_READS,
} from "../../agents/routing/account-references.js";
import { ownSignInProviderOf } from "../../canon/harnesses/index.js";
import { isMachineSignInHome, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readMachine } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";

const log = createSubsystemLogger("gateway/sign-in-home-forget");

export type ForgetSignInHomeResult =
  | { ok: true; profileId: string }
  | {
      ok: false;
      code:
        | "invalid_harness"
        | "invalid_home"
        | "machine_not_found"
        | "machine_not_sidekick"
        | "not_found"
        | "home_in_use"
        | "store_unavailable";
      message: string;
      /** For `home_in_use`: who still uses the home, by kind. */
      usedBy?: {
        /** Agents whose row runs in the home. */
        agents: string[];
        /** Other harness agents whose allowed or chosen model names it. */
        agentModels: string[];
        pools: string[];
        /** Routing lists, rule ids, and "default chain". */
        routing: string[];
        redirects: number;
        sessions: string[];
      };
    };

export type ForgetSignInHomeDeps = {
  readMachine?: (name: string) => MachineRecord | undefined;
  listHarnesses?: () => Array<
    Pick<AgentHarnessRow, "agentId" | "harness" | "machine" | "signInHome" | "models" | "model">
  >;
  /** The other reads `findAccountReferences` takes (routing table, pools, redirects); the live ones when absent. */
  references?: Partial<AccountReferenceReads>;
  /**
   * The sessions open now on that computer and home (the ACP manager's `liveHarnessSessionsOn`). Required, so no
   * caller can forget a home without asking what runs on it.
   */
  liveSessionsOn: (target: { nodeId: string; home: string }) => string[];
  store?: () => Pick<AuthProfileStore, "profiles">;
  deleteProfile?: (profileId: string) => Promise<{ status: string }>;
};

export async function forgetSignInHome(
  params: { harness: string; machine: string; home: string },
  deps: ForgetSignInHomeDeps,
): Promise<ForgetSignInHomeResult> {
  const harness = params.harness.trim().toLowerCase();
  const provider = ownSignInProviderOf(harness);
  if (!provider) {
    return { ok: false, code: "invalid_harness", message: `Harness "${harness}" keeps no sign-in on a computer.` };
  }
  const home = params.home.trim().toLowerCase();
  if (!isMachineSignInHome(home)) {
    return { ok: false, code: "invalid_home", message: `"${params.home}" is not a sign-in home folder name.` };
  }
  const machine = (deps.readMachine ?? readMachine)(params.machine.trim().toLowerCase());
  if (!machine) {
    return { ok: false, code: "machine_not_found", message: `There is no machine called ${params.machine}.` };
  }
  if (machine.kind !== "sidekick" || !machine.nodeId) {
    return {
      ok: false,
      code: "machine_not_sidekick",
      message: `Machine ${machine.name} is not a paired Sidekick computer, so it keeps no sign-in home.`,
    };
  }
  const nodeId = machine.nodeId;
  const profileId = machineSignInProfileId(nodeId, provider, home);
  const where = `~/${home} on ${machine.name}`;

  let stored: Pick<AuthProfileStore, "profiles">;
  try {
    stored = deps.store ? deps.store() : loadAuthProfileStore();
  } catch {
    return { ok: false, code: "store_unavailable", message: `The account store could not be read; ${where} was kept.` };
  }
  if (!isMachineSignInCredential(stored.profiles[profileId])) {
    return { ok: false, code: "not_found", message: `Arc keeps no sign-in for ${where}.` };
  }

  const listHarnesses = deps.listHarnesses ?? listAgentHarnesses;
  const agents = listHarnesses()
    .filter(
      (row) =>
        row.harness.trim().toLowerCase() === harness &&
        row.signInHome === home &&
        row.machine?.trim().toLowerCase() === machine.name,
    )
    .map((row) => row.agentId);
  let refs: ReturnType<typeof findAccountReferences>;
  try {
    refs = findAccountReferences(profileId, {
      ...LIVE_ACCOUNT_REFERENCE_READS,
      listHarnesses,
      ...deps.references,
    });
  } catch {
    // Any place that cannot be read may name it: kept, rather than guessed.
    return {
      ok: false,
      code: "store_unavailable",
      message: `The routing rules, pools or agents could not be read; ${where} was kept.`,
    };
  }
  const agentModels = refs.harnessAgents.filter((id) => !agents.includes(id));
  const pools = [...refs.pools, ...refs.unreadablePools];
  const routing = [
    ...refs.routingLists.map((id) => `list ${id}`),
    ...refs.routingRules.map((id) => `rule ${id}`),
    ...(refs.defaultChain ? ["default chain"] : []),
  ];
  const sessions = deps.liveSessionsOn({ nodeId, home });
  if (
    agents.length > 0 ||
    agentModels.length > 0 ||
    pools.length > 0 ||
    routing.length > 0 ||
    refs.redirects > 0 ||
    sessions.length > 0
  ) {
    const parts = [
      ...(agents.length > 0 ? [`agents ${agents.join(", ")} run in it: move them to another home first`] : []),
      ...(agentModels.length > 0
        ? [`agents ${agentModels.join(", ")} name it in their models: change their model first`]
        : []),
      ...(pools.length > 0 ? [`pools ${pools.join(", ")} list it: take it out of them first`] : []),
      ...(routing.length > 0 ? [`routing (${routing.join(", ")}) names it: remove those entries first`] : []),
      ...(refs.redirects > 0 ? [`${refs.redirects} migration redirect(s) name it: remove them first`] : []),
      ...(sessions.length > 0 ? [`${sessions.length} session(s) are open on it: end them first`] : []),
    ];
    return {
      ok: false,
      code: "home_in_use",
      message: `The sign-in in ${where} was not forgotten, and nothing was changed: ${parts.join("; ")}.`,
      usedBy: { agents, agentModels, pools, routing, redirects: refs.redirects, sessions },
    };
  }

  // Nothing named it a moment ago; anything that appears before the delete is reported, never rewritten.
  const deleted = await (
    deps.deleteProfile ?? (async (id: string) => await deleteAuthProfile({ profileId: id, afterwards: "report" }))
  )(profileId);
  if (deleted.status === "not_found") {
    return { ok: false, code: "not_found", message: `Arc keeps no sign-in for ${where}.` };
  }
  if (deleted.status !== "deleted") {
    return {
      ok: false,
      code: "store_unavailable",
      message: `The account store could not be written; ${where} was kept.`,
    };
  }
  log.info(`evt=sign-in-home-forgotten profile=${profileId}`);
  return { ok: true, profileId };
}
