/**
 * Forget a sign-in home (`home:<name>`) Arc keeps on a paired computer: its account (`<provider>:<nodeId>~<home>`)
 * leaves the store through `deleteAuthProfile`, and the store's own reconcile drops its switches, rest and parking with
 * it, so a home added again starts on its defaults. It is no longer listed, probed or read for quota.
 *
 * Refused while anything still uses the home, naming each user and what to do about it, to whoever asked (Frank,
 * D-1221-refuse-and-name-the-fix-dont-silently-move: "The operator should be told to move the project, or the agent
 * trying to do it ... dont try and automate it"): an agent whose row runs in it, a pool that lists it (among its sign-ins,
 * `harnessSignInRefs`, or in its account order; a pool whose list cannot be read counts), a routing rule or the default
 * chain that names it, or a session open on it now. Nothing is unlisted, moved or ended for them, and no other home
 * takes its place: by the time the account is deleted, `deleteAuthProfile`'s own clean-up of routing and pool order has
 * nothing left to do.
 *
 * Nothing on the computer is touched: the folder and the CLI's sign-in in it stay where they are, and nothing is copied
 * anywhere. Removing the home from the last pool is not this: a pool membership never disconnects a login.
 */

import { listAgentHarnesses, type AgentHarnessRow } from "../../agents/agent-harness/store.js";
import { isMachineSignInCredential } from "../../agents/auth-profiles/machine-sign-in-credential.js";
import { deleteAuthProfile } from "../../agents/auth-profiles/profiles.js";
import { loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { listAccountPools, type AccountPool } from "../../agents/routing/pools-store.js";
import { routingNamingAccounts } from "../../agents/routing/removed-account-entries.js";
import { readRoutingTable } from "../../agents/routing/store.js";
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
      /** For `home_in_use`: who still uses the home, by kind (routing: rule ids, and "default chain"). */
      usedBy?: { agents: string[]; pools: string[]; routing: string[]; sessions: string[] };
    };

export type ForgetSignInHomeDeps = {
  readMachine?: (name: string) => MachineRecord | undefined;
  listHarnesses?: () => Array<Pick<AgentHarnessRow, "agentId" | "harness" | "machine" | "signInHome">>;
  listPools?: () => Array<
    Pick<AccountPool, "id" | "name" | "accountOrder" | "harnessSignInRefs" | "harnessSignInRefsError">
  >;
  /** The routing rules, and whether the default chain, that name these accounts by `@profile`. */
  routingNaming?: (profileIds: ReadonlySet<string>) => { rules: string[]; defaultChain: boolean };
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

  const agents = (deps.listHarnesses ?? listAgentHarnesses)()
    .filter(
      (row) =>
        row.harness.trim().toLowerCase() === harness &&
        row.signInHome === home &&
        row.machine?.trim().toLowerCase() === machine.name,
    )
    .map((row) => row.agentId);
  let pools: string[];
  try {
    // A pool whose sign-in list cannot be read may list it: kept, and named, rather than guessed.
    pools = (deps.listPools ?? listAccountPools)()
      .filter(
        (pool) =>
          pool.harnessSignInRefsError !== undefined ||
          pool.harnessSignInRefs?.includes(profileId) ||
          pool.accountOrder?.includes(profileId),
      )
      .map((pool) => pool.name || pool.id);
  } catch {
    return { ok: false, code: "store_unavailable", message: `The pools could not be read; ${where} was kept.` };
  }
  let routing: string[];
  try {
    const naming = (deps.routingNaming ?? ((ids) => routingNamingAccounts(readRoutingTable(), ids)))(
      new Set([profileId]),
    );
    routing = [...naming.rules, ...(naming.defaultChain ? ["default chain"] : [])];
  } catch {
    return { ok: false, code: "store_unavailable", message: `The routing rules could not be read; ${where} was kept.` };
  }
  const sessions = deps.liveSessionsOn({ nodeId, home });
  if (agents.length > 0 || pools.length > 0 || routing.length > 0 || sessions.length > 0) {
    const parts = [
      ...(agents.length > 0 ? [`agents ${agents.join(", ")} run in it: move them to another home first`] : []),
      ...(pools.length > 0 ? [`pools ${pools.join(", ")} list it: take it out of them first`] : []),
      ...(routing.length > 0 ? [`routing (${routing.join(", ")}) names it: take it out of those first`] : []),
      ...(sessions.length > 0 ? [`${sessions.length} session(s) are open on it: end them first`] : []),
    ];
    return {
      ok: false,
      code: "home_in_use",
      message: `The sign-in in ${where} was not forgotten, and nothing was changed: ${parts.join("; ")}.`,
      usedBy: { agents, pools, routing, sessions },
    };
  }

  const deleted = await (deps.deleteProfile ?? (async (id: string) => await deleteAuthProfile({ profileId: id })))(
    profileId,
  );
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
