/**
 * Forget a sign-in home (`home:<name>`) Arc keeps on a paired computer: its account (`<provider>:<nodeId>~<home>`) and
 * the operator's switches for it leave the store, so the home is no longer listed, probed or read for quota. It is
 * refused while anything still uses the home, and each user is named: an agent whose row runs in it, a pool that lists
 * it among its sign-ins (`harnessSignInRefs`, or a pool whose list cannot be read), or a session open on it now.
 *
 * Nothing on the computer is touched: the folder and the CLI's sign-in in it stay where they are, and nothing is copied
 * anywhere. Removing the home from the last pool is not this: a pool membership never disconnects a login.
 */

import { listAgentHarnesses, type AgentHarnessRow } from "../../agents/agent-harness/store.js";
import { isMachineSignInCredential } from "../../agents/auth-profiles/machine-sign-in-credential.js";
import { deleteAuthProfile } from "../../agents/auth-profiles/profiles.js";
import { loadAuthProfileStore, updateAuthProfileStoreWithLock } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { listAccountPools, type AccountPool } from "../../agents/routing/pools-store.js";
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
      usedBy?: { agents: string[]; pools: string[]; sessions: string[] };
    };

export type ForgetSignInHomeDeps = {
  readMachine?: (name: string) => MachineRecord | undefined;
  listHarnesses?: () => Array<Pick<AgentHarnessRow, "agentId" | "harness" | "machine" | "signInHome">>;
  listPools?: () => Array<Pick<AccountPool, "id" | "name" | "harnessSignInRefs" | "harnessSignInRefsError">>;
  /**
   * The sessions open now on that computer and home (the ACP manager's `liveHarnessSessionsOn`). Required, so no
   * caller can forget a home without asking what runs on it.
   */
  liveSessionsOn: (target: { nodeId: string; home: string }) => string[];
  store?: () => Pick<AuthProfileStore, "profiles">;
  deleteProfile?: (profileId: string) => Promise<{ status: string }>;
  clearSwitches?: (profileId: string) => Promise<void>;
};

/** The per-account intent kept beside a credential, keyed by its id: a home added again later starts with none. */
const SWITCH_KEYS = [
  "agentUse",
  "arcUse",
  "unattendedUse",
  "othersUse",
  "operatorDisabled",
  "usageStats",
] as const satisfies ReadonlyArray<keyof AuthProfileStore>;

async function clearSwitchesLive(profileId: string): Promise<void> {
  await updateAuthProfileStoreWithLock({
    updater: (store) => {
      let changed = false;
      for (const key of SWITCH_KEYS) {
        const map = store[key] as Record<string, unknown> | undefined;
        if (map && Object.hasOwn(map, profileId)) {
          delete map[profileId];
          changed = true;
        }
      }
      return changed;
    },
  });
}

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
      .filter((pool) => pool.harnessSignInRefsError !== undefined || pool.harnessSignInRefs?.includes(profileId))
      .map((pool) => pool.name || pool.id);
  } catch {
    return { ok: false, code: "store_unavailable", message: `The pools could not be read; ${where} was kept.` };
  }
  const sessions = deps.liveSessionsOn({ nodeId, home });
  if (agents.length > 0 || pools.length > 0 || sessions.length > 0) {
    const parts = [
      ...(agents.length > 0 ? [`agents ${agents.join(", ")} run in it`] : []),
      ...(pools.length > 0 ? [`pools ${pools.join(", ")} list it`] : []),
      ...(sessions.length > 0 ? [`${sessions.length} session(s) are open on it`] : []),
    ];
    return {
      ok: false,
      code: "home_in_use",
      message: `The sign-in in ${where} was kept: ${parts.join("; ")}. Move or end them first.`,
      usedBy: { agents, pools, sessions },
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
  try {
    await (deps.clearSwitches ?? clearSwitchesLive)(profileId);
  } catch {
    // The account is gone but its switches stayed: said in the log, since a home added again under the same id
    // would start with them.
    log.warn(`evt=sign-in-home-switches-uncleared profile=${profileId}`);
  }
  log.info(`evt=sign-in-home-forgotten profile=${profileId}`);
  return { ok: true, profileId };
}
