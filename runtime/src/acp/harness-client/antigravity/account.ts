/**
 * The account Arc keeps for the Google sign-in the user's own Antigravity CLI holds on their computer (plan A-1126-42,
 * part B): `<provider>:<nodeId>`, `provider` being the harness definition's `login.provider` (`google-antigravity`), a
 * `machine` credential with no secret (canon `machine-sign-in.ts`). This is its one writer.
 *
 * Arc runs nothing on the computer to learn about the sign-in (no `agy -p` of any kind): the account says only what the
 * sessions themselves saw.
 * - A session that opens names the sign-in's plan (agy's tier, "Google AI Ultra"), kept in the account's `metadata.plan`,
 *   creating the account signed in when it has none: Google named the plan, so the sign-in works.
 * - A turn that ends well sets `signed-in`, creating the account on its computer's first such turn, with the computer's
 *   name.
 * - A turn or an open that fails on the sign-in sets `expired` (signed out), or `needs-verifying` (Google's "not
 *   eligible for Antigravity ... Verify your account"), creating the account when it has none.
 * - `harness_setup` tells it the email the person gave (kept as told, never checked) and a status the setup saw.
 * - A Google limit at a turn rests the whole account (`usageStats[id].usageCooldownUntil`, through the usage cooldown's
 *   own writer), creating it signed in when it has none. That cooldown is the one store of the rest: the start and turn
 *   refusals, the Accounts row, the harness pool and the status corner's tile all read it.
 *
 * `statusAt` is when the status last changed, so a turn that finds nothing new writes nothing. Writes go through the
 * store's locked update path; a failed write is logged and changes nothing else.
 */

import { isMachineSignInCredential } from "../../../agents/auth-profiles/machine-sign-in-credential.js";
import { loadAuthProfileStore, updateAuthProfileStoreWithLock } from "../../../agents/auth-profiles/store.js";
import type { AuthProfileStore, MachineSignInCredential } from "../../../agents/auth-profiles/types.js";
import { markProfileUsageCooldown } from "../../../agents/auth-profiles/usage.js";
import type { HarnessSignInChange } from "../../../agents/harnesses/types.js";
import {
  MACHINE_SIGN_IN_METADATA,
  type MachineSignInProvider,
  type MachineSignInStatus,
  machineSignInProfileId,
} from "../../../canon/machine-sign-in.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";

const log = createSubsystemLogger("acp/antigravity-account");

/** The longest email kept: an address, never a message. */
const MAX_EMAIL = 254;

/** What changes the account: what a session's turns found, or what the person told the setup. */
export type AgySignInChange = HarnessSignInChange;

/** The account of `provider`'s sign-in on `nodeId`, when the store holds one. */
export function agySignInAccountOf(
  store: AuthProfileStore,
  nodeId: string,
  provider: MachineSignInProvider,
): MachineSignInCredential | undefined {
  const found = store.profiles[machineSignInProfileId(nodeId, provider)];
  return isMachineSignInCredential(found) ? found : undefined;
}

/** A told email as kept: trimmed, one address-shaped word, bounded; none for anything else. */
export function toldEmail(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const email = value.trim();
  return email.length <= MAX_EMAIL && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) ? email : undefined;
}

function nextStatus(
  current: MachineSignInStatus | undefined,
  change: AgySignInChange,
): MachineSignInStatus | undefined {
  switch (change.kind) {
    case "turn-ok":
      return "signed-in";
    case "failed":
      return change.status;
    case "told":
      return change.status ?? current;
    case "resting":
    case "plan":
      // A limit or a plan comes only from Google answering the sign-in: it works, unless something already said not.
      return current ?? "signed-in";
  }
}

/**
 * Applies one change to the store in place, and answers whether anything changed. A turn's outcome, a rest or a plan
 * creates the account; an email told with no status only updates one that exists.
 */
export function applyAgySignIn(
  store: AuthProfileStore,
  params: {
    provider: MachineSignInProvider;
    nodeId: string;
    computerName?: string;
    now: number;
    change: AgySignInChange;
  },
): boolean {
  const { provider, nodeId, change, now } = params;
  const profileId = machineSignInProfileId(nodeId, provider);
  const existing = store.profiles[profileId];
  // Never over another kind of entry at this id: that is not this writer's.
  if (existing && !isMachineSignInCredential(existing)) {
    return false;
  }
  const status = nextStatus(existing?.status, change);
  if (!status) {
    return false;
  }
  const metadata: Record<string, string> = { ...existing?.metadata };
  const computerName = params.computerName?.trim();
  if (computerName) {
    metadata[MACHINE_SIGN_IN_METADATA.computerName] = computerName.slice(0, 200);
  }
  if (change.kind === "plan") {
    metadata[MACHINE_SIGN_IN_METADATA.plan] = change.name;
  }
  let email = existing?.email;
  if (change.kind === "told" && change.email) {
    email = change.email;
    metadata[MACHINE_SIGN_IN_METADATA.emailTold] = "1";
  }
  const next: MachineSignInCredential = {
    type: "machine",
    provider,
    nodeId,
    status,
    statusAt: existing && existing.status === status ? existing.statusAt : now,
    ...(email ? { email } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
  if (existing && JSON.stringify(existing) === JSON.stringify(next)) {
    return false;
  }
  store.profiles[profileId] = next;
  return true;
}

export type AgyAccountDeps = {
  /** The store as it reads now, without its lock: to skip a write that would change nothing. */
  read: () => AuthProfileStore;
  update: typeof updateAuthProfileStoreWithLock;
  markCooldown: typeof markProfileUsageCooldown;
};

const liveDeps: AgyAccountDeps = {
  read: () => loadAuthProfileStore(),
  update: updateAuthProfileStoreWithLock,
  markCooldown: markProfileUsageCooldown,
};

/** Applies one change through the store's locked update, and answers the account as stored after it. */
async function applyAndStore(
  params: Parameters<typeof applyAgySignIn>[1],
  deps: AgyAccountDeps,
): Promise<MachineSignInCredential | undefined> {
  const { provider, nodeId } = params;
  // Every turn that ends well says so: only one that would change the account takes the store's lock.
  const seen = structuredClone(deps.read());
  if (!applyAgySignIn(seen, params)) {
    return agySignInAccountOf(seen, nodeId, provider);
  }
  let changed = false;
  const store = await deps.update({
    updater: (fresh) => {
      changed = applyAgySignIn(fresh, params);
      return changed;
    },
  });
  if (!store) {
    return undefined;
  }
  const account = agySignInAccountOf(store, nodeId, provider);
  if (changed && account) {
    log.info(
      `evt=agy-account-recorded profile=${machineSignInProfileId(nodeId, provider)} status=${account.status} by=${params.change.kind}`,
    );
  }
  return account;
}

/**
 * Records one change on the account of the sign-in on `nodeId`, and answers the account as stored after it (none when
 * there is none, or the store could not be written). Never throws.
 */
export async function recordAgySignIn(
  params: {
    provider: MachineSignInProvider;
    nodeId: string;
    computerName?: string;
    now: number;
    change: AgySignInChange;
  },
  deps: AgyAccountDeps = liveDeps,
): Promise<MachineSignInCredential | undefined> {
  const { provider } = params;
  const profileId = machineSignInProfileId(params.nodeId, provider);
  try {
    const account = await applyAndStore(params, deps);
    if (params.change.kind === "resting" && account) {
      // The rest is the account's usage cooldown, through that cooldown's own writer, under its own lock.
      const { rest } = params.change;
      await deps.markCooldown({ store: deps.read(), profileId, until: rest.until, reason: rest.reason });
      log.info(`evt=agy-account-resting profile=${profileId} until=${new Date(rest.until).toISOString()}`);
    }
    return account;
  } catch (error) {
    log.warn(`evt=agy-account-unwritten profile=${profileId} error=${error instanceof Error ? error.name : "Error"}`);
    return undefined;
  }
}
