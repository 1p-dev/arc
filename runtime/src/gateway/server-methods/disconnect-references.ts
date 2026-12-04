/**
 * A disconnect checks what still names the connection first (T-763d03a052cd). `providers.delete`, and
 * `onboard.auth.remove` when it takes a provider's last account, run the retarget planner's disconnect check
 * (`agents/providers/retarget/retarget.ts` `checkDisconnect`). When harness agents, cron jobs, chats, routing chains
 * or settings still name it, the call answers `references_left` with the counted list and a fingerprint, and removes
 * nothing; the same call with `acknowledgeReferences` set to that fingerprint goes ahead. It never refuses for good
 * (D-1130-own-setup-is-a-yes): the owner may mean to disconnect anyway, or retarget first. The page asks with the
 * list; the `providers` tool turns it into its confirm step. A check that cannot run never stops a disconnect.
 */

import { virtualAccountConnectionOf } from "../../agents/auth-profiles/adapter-sync.js";
import { loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileCredential } from "../../agents/auth-profiles/types.js";
import {
  checkDisconnect,
  type DisconnectCheck,
  disconnectCountsLine,
  type RetargetStores,
} from "../../agents/providers/retarget/retarget.js";
import { liveRetargetStores } from "../../agents/providers/retarget/stores.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("gateway/providers");

/** The most places one answer lists by name; the counts always cover all of them. */
export const DISCONNECT_REFERENCES_LISTED = 40;

export const REFERENCES_LEFT = "references_left";

export type ReferencesLeftPayload = {
  error: typeof REFERENCES_LEFT;
  message: string;
  check: Omit<DisconnectCheck, "references"> & {
    references: DisconnectCheck["references"];
    /** Places named beyond the list's cap. */
    more: number;
  };
};

export type DisconnectGate = { go: true; check?: DisconnectCheck } | { go: false; payload: ReferencesLeftPayload };

export type DisconnectGateDeps = {
  stores?: () => RetargetStores;
  check?: typeof checkDisconnect;
};

/** The answer's sentence: what still names it, and the two ways on. */
export function referencesLeftMessage(check: Pick<DisconnectCheck, "from" | "counts" | "unread">): string {
  const unread = check.unread.length > 0 ? ` (not all read: ${check.unread.join("; ")})` : "";
  return `${disconnectCountsLine(check)} still name ${check.from}${unread}. Disconnecting leaves them on models nothing serves until each is changed. Retarget them onto another connection first, or confirm to disconnect anyway.`;
}

export async function disconnectGate(
  from: string,
  acknowledged: unknown,
  deps: DisconnectGateDeps = {},
): Promise<DisconnectGate> {
  let check: DisconnectCheck;
  try {
    check = await (deps.check ?? checkDisconnect)((deps.stores ?? liveRetargetStores)(), from);
  } catch (err) {
    log.warn(`evt=disconnect_check_failed provider=${from} error=${err instanceof Error ? err.message : String(err)}`);
    return { go: true };
  }
  if (check.total === 0) {
    return { go: true, check };
  }
  if (typeof acknowledged === "string" && acknowledged.trim() === check.fingerprint) {
    log.info(
      `evt=disconnect_with_references provider=${from} total=${check.total} ${Object.entries(check.counts)
        .map(([group, n]) => `${group}=${n}`)
        .join(" ")}`,
    );
    return { go: true, check };
  }
  const { references, ...rest } = check;
  return {
    go: false,
    payload: {
      error: REFERENCES_LEFT,
      message: referencesLeftMessage(check),
      check: {
        ...rest,
        references: references.slice(0, DISCONNECT_REFERENCES_LISTED),
        more: Math.max(0, references.length - DISCONNECT_REFERENCES_LISTED),
      },
    },
  };
}

type ProfilesView = { profiles: Record<string, { provider?: unknown } | undefined> };

function providerOfProfile(profileId: string, entry: { provider?: unknown } | undefined): string {
  const explicit = typeof entry?.provider === "string" ? entry.provider.trim() : "";
  return (explicit || profileId.slice(0, Math.max(0, profileId.indexOf(":")))).toLowerCase();
}

/**
 * The provider whose last account `profileId` is, or undefined when it is not stored or the provider has another
 * account (removing one of several leaves the connection serving, so it needs no check).
 */
export function lastAccountProvider(
  profileId: string,
  store: ProfilesView = loadAuthProfileStore() as ProfilesView,
): string | undefined {
  const entry = store.profiles[profileId];
  if (!entry) {
    return undefined;
  }
  const provider = providerOfProfile(profileId, entry);
  if (!provider) {
    return undefined;
  }
  // Synced virtual accounts (and legacy router-derived accounts) belonging to `profileId` go with it in the same
  // removal, so they keep no part of the provider connected.
  const others = Object.entries(store.profiles).some(
    ([id, other]) =>
      id !== profileId &&
      other &&
      providerOfProfile(id, other) === provider &&
      virtualAccountConnectionOf(other as AuthProfileCredential) !== profileId,
  );
  return others ? undefined : provider;
}
