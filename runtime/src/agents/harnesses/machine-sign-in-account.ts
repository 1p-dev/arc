/**
 * Generic persistence for a machine-held vendor-CLI sign-in account (`<provider>:<nodeId>`, or
 * `<provider>:<nodeId>~<home>` for a home of its own; a `machine` credential
 * with no secret, canon `machine-sign-in.ts`). Provider-free: every own-sign-in extension uses this through core's
 * `ProviderHarnessSignInRuntimeContext`.
 *
 * The account records what sessions saw, what the person told `harness_setup`, and, for a home of its own, what
 * setup's `login --status` probe of that home saw (no secret either way).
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
  machineSignInProviderOfHarness,
} from "../../canon/machine-sign-in.js";
import { readMachineQuotaSpent } from "../../gateway/harness-pool/machine-quota-spent.js";
import {
  machineSignInChangedAt,
  recordMachineQuotaExhausted,
  recordMachineQuotaRenewed,
  recordMachineSignInChanged,
} from "../../gateway/harness-pool/machine-sessions.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isMachineSignInCredential, seenEmailOf } from "../auth-profiles/machine-sign-in-credential.js";
import { loadAuthProfileStore, updateAuthProfileStoreWithLock } from "../auth-profiles/store.js";
import type { AuthProfileStore, MachineSignInCredential } from "../auth-profiles/types.js";
import { clearAuthProfileCooldown, markProfileUsageCooldown } from "../auth-profiles/usage.js";
import { applyProbedIdentity, confirmMachineSignInIdentity, toldEmailMayAnchor } from "./machine-sign-in-identity.js";
import type { HarnessSignInChange } from "./types.js";

/**
 * A change this writer takes: a session's or the setup's (`HarnessSignInChange`), or a status probe of a sign-in home
 * (setup's, or the Machines tab's) that answered signed in, with the email it showed (kept as seen, not as told). A
 * probe only ever creates a home's missing account: it never changes one that exists, its status, email or switch.
 */
export type MachineSignInAccountChange =
  | HarnessSignInChange
  /** `gone`: the probe answered, and showed no sign-in there. `begunAt`: when the probe was started, epoch ms. */
  | { kind: "probed"; email?: string; gone?: true; begunAt?: number }
  /** The operator signed in there from Arc, and the CLI said it worked. */
  | { kind: "signed-in-again" }
  /** The operator confirmed the sign-in a probe saw as the account's identity (`confirmMachineSignInIdentity`). */
  | { kind: "confirmed" };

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
  change: MachineSignInAccountChange,
): MachineSignInStatus | undefined {
  switch (change.kind) {
    case "turn-ok":
    case "probed":
    case "signed-in-again":
      return "signed-in";
    case "failed":
      return change.status;
    case "told":
      return change.status ?? current;
    case "confirmed":
      return current;
    case "resting":
    case "plan":
      // A limit or a plan comes only from the provider answering the sign-in: it works, unless already marked otherwise.
      return current ?? "signed-in";
  }
}

/** Whether the change says the sign-in was made again, and not who it is. */
function madeAgain(change: MachineSignInAccountChange): boolean {
  return change.kind === "signed-in-again" || (change.kind === "told" && change.status === "signed-in");
}

/**
 * A home's account starts with the "Let my agents use it" switch of the computer's own sign-in there: its stored
 * setting copied once, when the home's account is first made, and the home's own switch after that. With none stored,
 * both read the same provider default, so nothing is copied.
 */
function startHomeAgentUse(
  store: AuthProfileStore,
  provider: MachineSignInProvider,
  nodeId: string,
  profileId: string,
): void {
  const own = store.agentUse?.[machineSignInProfileId(nodeId, provider)];
  if (!own || store.agentUse?.[profileId] !== undefined) {
    return;
  }
  // The home starts with the computer's own decision as it stands, its setter and time included: `by` is read back as
  // "operator", "upgrade" or a session key (`onboard-agent-use.ts`), so a made-up setter would name the wrong one.
  store.agentUse = { ...store.agentUse, [profileId]: { ...own } };
}

/**
 * Applies one change to the store in place, and answers whether anything changed. A turn's outcome, a rest, a plan or
 * a probe that saw it signed in creates the account; an email told with no status only updates one that exists.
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
    change: MachineSignInAccountChange;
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
  // A probe begun before the sign-in was made again may show the one before it.
  const unreadSince = Number(existing?.metadata?.[MACHINE_SIGN_IN_METADATA.signInUnreadSince]);
  if (change.kind === "probed" && change.begunAt !== undefined && unreadSince > change.begunAt) {
    return false;
  }
  // Whether the last probe that answered found a sign-in there is a mark of its own: the email seen before stays, since
  // it is what tells which account this is.
  if (change.kind === "probed" && change.gone) {
    if (!existing || existing.metadata?.[MACHINE_SIGN_IN_METADATA.signInGone] === "1") {
      return false;
    }
    store.profiles[profileId] = {
      ...existing,
      metadata: { ...existing.metadata, [MACHINE_SIGN_IN_METADATA.signInGone]: "1" },
    };
    return true;
  }
  if (
    change.kind === "probed" &&
    toldEmail(change.email) &&
    existing?.metadata?.[MACHINE_SIGN_IN_METADATA.signInGone]
  ) {
    const { [MACHINE_SIGN_IN_METADATA.signInGone]: _back, ...metadata } = existing.metadata;
    store.profiles[profileId] = { ...existing, metadata };
    // The rest of what the probe saw, on the account without the mark.
    applyMachineSignIn(store, params);
    return true;
  }
  // A probe makes a home's missing account, never the account's own home's. On an account that exists it only keeps
  // the email it saw (`seenEmail`): never its status, its told email or its switch.
  if (change.kind === "probed" && !existing && !home) {
    return false;
  }
  if (change.kind === "probed" && existing) {
    const seen = toldEmail(change.email);
    if (!seen) {
      return false;
    }
    const probed = applyProbedIdentity(existing, seen, now);
    if (probed.event === "unchanged") {
      return false;
    }
    if (probed.event === "adopted-other" || probed.event === "drifted" || probed.event === "drift-cleared") {
      // Never the addresses: which account, and what the probe did to its identity.
      log.warn(`evt=${accountLogEventPrefix(provider)}-identity profile=${profileId} result=${probed.event}`);
    }
    store.profiles[profileId] = probed.account;
    return true;
  }
  if (change.kind === "confirmed") {
    const confirmed = existing ? confirmMachineSignInIdentity(existing) : undefined;
    if (!confirmed || JSON.stringify(confirmed) === JSON.stringify(existing)) {
      return false;
    }
    store.profiles[profileId] = confirmed;
    return true;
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
  if (madeAgain(change)) {
    metadata[MACHINE_SIGN_IN_METADATA.signInUnreadSince] = String(Math.trunc(now));
    if (!metadata[MACHINE_SIGN_IN_METADATA.seenEmail]) {
      metadata[MACHINE_SIGN_IN_METADATA.accountMovedAt] = String(Math.trunc(now));
    }
  }
  let email = existing?.email;
  // A told email sets the anchor only while no probe has checked it: never an agent's word over what the computer showed.
  if (change.kind === "told" && change.email && toldEmailMayAnchor(existing)) {
    email = change.email;
    metadata[MACHINE_SIGN_IN_METADATA.emailTold] = "1";
  }
  if (!existing) {
    // Every account made from now on has its email as its identity anchor.
    metadata[MACHINE_SIGN_IN_METADATA.identityAnchored] = "1";
  }
  const probedEmail = change.kind === "probed" ? toldEmail(change.email) : undefined;
  if (probedEmail) {
    // Seen on the computer, on a new account: kept as seen, not as told.
    email = probedEmail;
    metadata[MACHINE_SIGN_IN_METADATA.seenEmail] = probedEmail;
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
  if (!existing && home) {
    startHomeAgentUse(store, provider, nodeId, profileId);
  }
  return true;
}

export type MachineSignInAccountDeps = {
  /** The store as it reads now, without its lock: to skip a write that would change nothing. */
  read: () => AuthProfileStore;
  update: typeof updateAuthProfileStoreWithLock;
  markCooldown: typeof markProfileUsageCooldown;
  clearCooldown: typeof clearAuthProfileCooldown;
  /** Whether the sign-in's quota is used up, by a read on its computer (`machine-quota-spent.ts`). */
  quotaSpent?: typeof readMachineQuotaSpent;
  /** The time a change is recorded at; `Date.now` when absent. */
  clock?: () => number;
};

const liveDeps: MachineSignInAccountDeps = {
  read: () => loadAuthProfileStore(),
  update: updateAuthProfileStoreWithLock,
  markCooldown: markProfileUsageCooldown,
  clearCooldown: clearAuthProfileCooldown,
};

/** Whether both name an email, and not the same one. */
function anotherEmail(before: string | undefined, after: string | undefined): boolean {
  return Boolean(before && after) && before?.trim().toLowerCase() !== after?.trim().toLowerCase();
}

/**
 * What one change says of the sign-in itself, from the account before and after it.
 *
 * - `signInChanged`: a probe saw another email there than the last one did, or the sign-in was made again.
 * - `accountChanged`: the account now stands for another email, by a probe or the operator's confirmation, and a probe
 *   had seen the one before. A told email never counts, as the one before or the one after: a limit is not lifted on
 *   an agent's word.
 */
function signInMoveOf(
  change: MachineSignInAccountChange,
  before: MachineSignInCredential | undefined,
  after: MachineSignInCredential,
): { signInChanged: boolean; accountChanged: boolean } {
  const { seenEmail, emailTold } = MACHINE_SIGN_IN_METADATA;
  const seenBefore = before?.metadata?.[seenEmail];
  return {
    signInChanged: madeAgain(change) || anotherEmail(seenBefore, after.metadata?.[seenEmail]),
    accountChanged:
      (change.kind === "probed" || change.kind === "confirmed") &&
      Boolean(seenBefore) &&
      before?.metadata?.[emailTold] !== "1" &&
      anotherEmail(before?.email, after.email),
  };
}

async function applyAndStore(
  params: Parameters<typeof applyMachineSignIn>[1],
  deps: MachineSignInAccountDeps,
): Promise<{ before: MachineSignInCredential | undefined; account: MachineSignInCredential | undefined } | undefined> {
  const { provider } = params;
  const target = { nodeId: params.nodeId, ...(params.home ? { home: params.home } : {}) };
  // Every turn that ends well says so: only one that would change the account takes the store's lock.
  const seen = structuredClone(deps.read());
  const seenBefore = machineSignInAccountOf(seen, target, provider);
  if (!applyMachineSignIn(seen, params)) {
    return { before: seenBefore, account: seenBefore };
  }
  let before: MachineSignInCredential | undefined;
  let account: MachineSignInCredential | undefined;
  let changed = false;
  const store = await deps.update({
    updater: (fresh) => {
      const current = machineSignInAccountOf(fresh, target, provider);
      before = current ? structuredClone(current) : undefined;
      changed = applyMachineSignIn(fresh, params);
      const after = machineSignInAccountOf(fresh, target, provider);
      account = changed ? (after ? structuredClone(after) : undefined) : before;
      return changed;
    },
  });
  if (!store) {
    return undefined;
  }
  if (changed && account) {
    log.info(
      `evt=${accountLogEventPrefix(provider)}-recorded profile=${machineSignInProfileId(target.nodeId, provider, target.home)} status=${account.status} by=${params.change.kind}`,
    );
  }
  return { before, account };
}

/**
 * How long a limit rests the sign-in. One only the turn's own text told of is read on the computer first: used up, it
 * rests until the reset that read shows; not used up, or signed in again meanwhile, it does not; unread, it rests for
 * the short time.
 */
async function confirmedRest(
  rest: Extract<MachineSignInAccountChange, { kind: "resting" }>["rest"],
  signIn: { provider: MachineSignInProvider; nodeId: string; home?: string },
  changedBefore: number | undefined,
  deps: MachineSignInAccountDeps,
): Promise<{ until: number; reason: string } | undefined> {
  if (machineSignInChangedAt(signIn) !== changedBefore) {
    return undefined;
  }
  if (rest.untilIfUnread === undefined) {
    return rest;
  }
  const spent = await (deps.quotaSpent ?? readMachineQuotaSpent)({
    provider: signIn.provider,
    nodeId: signIn.nodeId,
    ...(signIn.home ? { home: signIn.home } : {}),
  });
  if (spent.state === "left" || machineSignInChangedAt(signIn) !== changedBefore) {
    return undefined;
  }
  const until = spent.state === "spent" ? (spent.resetAt ?? rest.until) : rest.untilIfUnread;
  return { until, reason: rest.reason };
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
    change: MachineSignInAccountChange;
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
  const signIn = { provider, nodeId: params.nodeId, ...(params.home ? { home: params.home } : {}), now: params.now };
  try {
    const changedBefore = machineSignInChangedAt(signIn);
    const stored = await applyAndStore(params, deps);
    const account = stored?.account;
    const moved = account ? signInMoveOf(params.change, stored.before, account) : undefined;
    if (moved?.signInChanged) {
      // Stamped now that it is stored: a process that started before this was checked against the account before it.
      recordMachineSignInChanged({ ...signIn, now: (deps.clock ?? Date.now)() });
    }
    if (moved?.accountChanged) {
      // The rest was the account signed in before: this one has a quota of its own.
      await deps.clearCooldown({ store: deps.read(), profileId });
      recordMachineQuotaRenewed(signIn);
      log.info(`evt=${eventPrefix}-rest-lifted profile=${profileId} reason=another-account by=${params.change.kind}`);
    }
    if (params.change.kind === "resting" && account) {
      // The rest is the account's usage cooldown, through that cooldown's own writer, under its own lock.
      const rest = await confirmedRest(params.change.rest, signIn, changedBefore, deps);
      if (!rest) {
        log.info(`evt=${eventPrefix}-limit-not-confirmed profile=${profileId}`);
        return account;
      }
      await deps.markCooldown({
        store: deps.read(),
        profileId,
        until: rest.until,
        reason: rest.reason,
        now: params.now,
        recordFailureAt: true,
      });
      const { shouldNotifyAssigner } = recordMachineQuotaExhausted({ ...signIn, until: rest.until });
      log.info(
        `evt=${eventPrefix}-resting profile=${profileId} until=${new Date(rest.until).toISOString()} notifyAssigner=${shouldNotifyAssigner}`,
      );
    } else if (account && (params.change.kind === "turn-ok" || madeAgain(params.change))) {
      recordMachineQuotaRenewed(signIn);
    }
    return account;
  } catch (error) {
    log.warn(
      `evt=${eventPrefix}-unwritten profile=${profileId} error=${error instanceof Error ? error.name : "Error"}`,
    );
    return undefined;
  }
}

/**
 * The identity anchor of a harness's sign-in on a computer (its account's email), for a session's target at its start.
 * Only an email a probe saw there: a told one may be corrected by the first probe, and a chat started on it would then
 * read as started on another account. None when the store keeps no account there yet, or none was seen. Never throws.
 */
export function machineSignInAnchorEmail(params: {
  harness: string;
  nodeId: string;
  home?: string;
}): string | undefined {
  const provider = machineSignInProviderOfHarness(params.harness);
  if (!provider) {
    return undefined;
  }
  try {
    const account = machineSignInAccountOf(
      loadAuthProfileStore(),
      { nodeId: params.nodeId, ...(params.home ? { home: params.home } : {}) },
      provider,
    );
    const email = account?.email;
    return email && seenEmailOf(account) === email.trim().toLowerCase() ? email : undefined;
  } catch {
    return undefined;
  }
}
