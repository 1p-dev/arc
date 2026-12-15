/**
 * Generic persistence for a machine-held vendor-CLI sign-in account (`<provider>:<nodeId>`, or
 * `<provider>:<nodeId>~<home>` for a home of its own (T-1215); a `machine` credential
 * with no secret, canon `machine-sign-in.ts`). Provider-free: every own-sign-in extension uses this through core's
 * `ProviderHarnessSignInRuntimeContext`.
 *
 * Arc runs nothing on the computer to learn about the sign-in: the account records only what sessions saw and what
 * the person told `harness_setup`.
 */

import {
  GOOGLE_ANTIGRAVITY_PROVIDER,
  MACHINE_SIGN_IN_METADATA,
  parseMachineSignInPlanAt,
  type MachineSignInProvider,
  type MachineSignInStatus,
  type MachineSignInTarget,
  isMachineSignInHome,
  isMachineSignInProvider,
  machineSignInProfileId,
} from "../../canon/machine-sign-in.js";
import { recordMachineQuotaExhausted, recordMachineQuotaRenewed } from "../../gateway/harness-pool/machine-sessions.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isMachineSignInCredential } from "../auth-profiles/machine-sign-in-credential.js";
import { loadAuthProfileStore, updateAuthProfileStoreWithLock } from "../auth-profiles/store.js";
import type { AuthProfileStore, MachineSignInCredential } from "../auth-profiles/types.js";
import { markProfileUsageCooldown } from "../auth-profiles/usage.js";
import type { HarnessSignInChange } from "./types.js";

const log = createSubsystemLogger("agents/machine-sign-in-account");

function accountLogEventPrefix(provider: MachineSignInProvider): string {
  // Keep Antigravity's historical evt=agy-account-* names intact for logs and checks.
  return provider === GOOGLE_ANTIGRAVITY_PROVIDER ? "agy-account" : "machine-sign-in";
}

/** Minimum gap before rewriting `metadata.planAt` when a session reports the same plan name. */
export const MACHINE_SIGN_IN_PLAN_AT_REFRESH_MS = 60 * 60_000;

/** The longest email kept: an address, never a message. */
const MAX_EMAIL = 254;

/** The account of `provider`'s sign-in `target` names (a computer, and its home there), when the store holds one. */
export function machineSignInAccountOf(
  store: AuthProfileStore,
  target: MachineSignInTarget,
  provider: MachineSignInProvider,
): MachineSignInCredential | undefined {
  const found = store.profiles[machineSignInProfileId(target.nodeId, provider, target.home)];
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

/** The email on the account, as setup reports it: told by the person, never checked. */
export function ownSignInEmailWords(account: MachineSignInCredential | undefined): string | undefined {
  if (!account?.email) {
    return undefined;
  }
  return account.metadata?.[MACHINE_SIGN_IN_METADATA.emailTold] === "1"
    ? `${account.email} (as told, not checked)`
    : account.email;
}

function nextStatus(
  current: MachineSignInStatus | undefined,
  change: HarnessSignInChange,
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
      // A limit or a plan comes only from the provider answering the sign-in: it works, unless already marked otherwise.
      return current ?? "signed-in";
  }
}

/**
 * Applies one change to the store in place, and answers whether anything changed. A turn's outcome, a rest or a plan
 * creates the account; an email told with no status only updates one that exists.
 */
export function applyMachineSignIn(
  store: AuthProfileStore,
  params: {
    provider: MachineSignInProvider;
    nodeId: string;
    /** The CLI's home on the computer when it is one of its own; none for the account's own home. */
    home?: string;
    computerName?: string;
    now: number;
    change: HarnessSignInChange;
  },
): boolean {
  const { provider, nodeId, change, now } = params;
  // A home that is no folder name never makes an account: its id could not be read back.
  if (params.home !== undefined && !isMachineSignInHome(params.home)) {
    return false;
  }
  const home = params.home || undefined;
  const profileId = machineSignInProfileId(nodeId, provider, home);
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
    const prevPlan = metadata[MACHINE_SIGN_IN_METADATA.plan];
    const prevPlanAt = parseMachineSignInPlanAt(metadata);
    metadata[MACHINE_SIGN_IN_METADATA.plan] = change.name;
    if (
      prevPlan !== change.name ||
      prevPlanAt === undefined ||
      now - prevPlanAt >= MACHINE_SIGN_IN_PLAN_AT_REFRESH_MS
    ) {
      metadata[MACHINE_SIGN_IN_METADATA.planAt] = String(Math.trunc(now));
    }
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
    ...(home ? { home } : {}),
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

export type MachineSignInAccountDeps = {
  /** The store as it reads now, without its lock: to skip a write that would change nothing. */
  read: () => AuthProfileStore;
  update: typeof updateAuthProfileStoreWithLock;
  markCooldown: typeof markProfileUsageCooldown;
};

const liveDeps: MachineSignInAccountDeps = {
  read: () => loadAuthProfileStore(),
  update: updateAuthProfileStoreWithLock,
  markCooldown: markProfileUsageCooldown,
};

async function applyAndStore(
  params: Parameters<typeof applyMachineSignIn>[1],
  deps: MachineSignInAccountDeps,
): Promise<MachineSignInCredential | undefined> {
  const { provider } = params;
  const target = { nodeId: params.nodeId, ...(params.home ? { home: params.home } : {}) };
  // Every turn that ends well says so: only one that would change the account takes the store's lock.
  const seen = structuredClone(deps.read());
  if (!applyMachineSignIn(seen, params)) {
    return machineSignInAccountOf(seen, target, provider);
  }
  let changed = false;
  const store = await deps.update({
    updater: (fresh) => {
      changed = applyMachineSignIn(fresh, params);
      return changed;
    },
  });
  if (!store) {
    return undefined;
  }
  const account = machineSignInAccountOf(store, target, provider);
  if (changed && account) {
    log.info(
      `evt=${accountLogEventPrefix(provider)}-recorded profile=${machineSignInProfileId(target.nodeId, provider, target.home)} status=${account.status} by=${params.change.kind}`,
    );
  }
  return account;
}

/**
 * Records one change on the account of the sign-in on `nodeId` (in `home`, when one of its own), and answers the account as stored after it (none when
 * there is none, or the store could not be written). Never throws.
 */
export async function recordMachineSignIn(
  params: {
    provider: MachineSignInProvider;
    nodeId: string;
    home?: string;
    computerName?: string;
    now: number;
    change: HarnessSignInChange;
  },
  deps: MachineSignInAccountDeps = liveDeps,
): Promise<MachineSignInCredential | undefined> {
  const { provider } = params;
  const profileId = machineSignInProfileId(params.nodeId, provider, params.home);
  const eventPrefix = accountLogEventPrefix(provider);
  if (!isMachineSignInProvider(provider)) {
    log.warn(`evt=${eventPrefix}-unwritten profile=${profileId} reason=not_machine_sign_in_provider`);
    return undefined;
  }
  try {
    const account = await applyAndStore(params, deps);
    if (params.change.kind === "resting" && account) {
      // The rest is the account's usage cooldown, through that cooldown's own writer, under its own lock.
      const { rest } = params.change;
      await deps.markCooldown({
        store: deps.read(),
        profileId,
        until: rest.until,
        reason: rest.reason,
        now: params.now,
        recordFailureAt: true,
      });
      const { shouldNotifyAssigner } = recordMachineQuotaExhausted({
        provider,
        nodeId: params.nodeId,
        ...(params.home ? { home: params.home } : {}),
        until: rest.until,
        now: params.now,
      });
      log.info(
        `evt=${eventPrefix}-resting profile=${profileId} until=${new Date(rest.until).toISOString()} notifyAssigner=${shouldNotifyAssigner}`,
      );
    } else if (
      account &&
      (params.change.kind === "turn-ok" || (params.change.kind === "told" && params.change.status === "signed-in"))
    ) {
      recordMachineQuotaRenewed({
        provider,
        nodeId: params.nodeId,
        ...(params.home ? { home: params.home } : {}),
        now: params.now,
      });
    }
    return account;
  } catch (error) {
    log.warn(
      `evt=${eventPrefix}-unwritten profile=${profileId} error=${error instanceof Error ? error.name : "Error"}`,
    );
    return undefined;
  }
}
