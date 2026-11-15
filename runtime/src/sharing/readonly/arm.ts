/**
 * The `readonly` kind's arm of the sharing service: a read-only copy of a chat
 * that anyone with its link can read, made, updated, given a new link and
 * ended (the Share dialog's "Share a read-only copy", the Sharing page's
 * "Read-only copies").
 *
 * Who may do what, by the share rules (`authority.ts`):
 * - Making a copy and updating it (a new snapshot, or new settings) publish
 *   more of the chat: widening, a person's own connection or an approved card,
 *   never an agent on its own say. Which change takes the copy again, and which
 *   waits for Update copy, is `retake-rule.ts`.
 * - A new link and an end only narrow: any operator connection, an approved
 *   card, or the copied chat's own agent.
 * - The link is handed back only to a person or an approved card, never to a
 *   list, an event, a log or an agent's text.
 *
 * Ending a copy deletes it: the snapshot's folder and its row go, so nothing
 * of it is kept and its link answers the route's one 404.
 */

import { randomUUID } from "node:crypto";
import { resolveA2aExpectedOrigin } from "../../a2a/http/request-url.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { requireNarrowing, requireWidening } from "../authority.js";
import { expiryFromDays } from "../decide.js";
import { emitSharesChanged } from "../events.js";
import type { ShareAuthority, ShareRefusal, ShareView } from "../types.js";
import { deriveReadonlyLink, mintReadonlyDigest } from "./link.js";
import { narrowStoredReadonlySnapshot } from "./narrow.js";
import { narrowingOf, readonlyContentOf, readonlyWaitingFor, retakesOnUpdate } from "./retake-rule.js";
import { forgetReadonlySessions } from "./signin.js";
import { deleteReadonlySnapshot, removeReadonlyLeftovers } from "./snapshot-store.js";
import {
  deleteReadonlyCopyRow,
  getReadonlyCopy,
  insertReadonlyCopy,
  listExpiredReadonlyCopies,
  updateReadonlyCopy,
  type ReadonlyCopyPatch,
  type ReadonlyCopyRecord,
} from "./store.js";
import { readonlySecretValues, takeReadonlySnapshot, type TakeReadonlyDeps } from "./take.js";
import type { ReadonlyAccess, ReadonlyFilePick, ReadonlyOperatorLabel } from "./types.js";

export type ReadonlyResult<T> = ({ ok: true } & T) | ShareRefusal;

const NOT_FOUND: ShareRefusal = { ok: false, code: "share_not_found", message: "No read-only copy with that id here." };

/** A copy as the RPCs answer it: a share of kind `readonly`, owned here, with no roster and no documents. */
export function readonlyShareView(copy: ReadonlyCopyRecord, now: number): ShareView {
  const expired = copy.state === "active" && copy.expiresAt !== null && copy.expiresAt <= now;
  return {
    shareId: copy.localId,
    kind: "readonly",
    role: "owner",
    state: expired ? "expired" : copy.state,
    name: copy.name,
    sessionKey: copy.sessionKey,
    askedFromSessionKey: null,
    agentId: copy.agentId,
    ownerDisplayName: null,
    ownerInstallation: null,
    ownerHost: "",
    expiresAt: copy.expiresAt,
    linkRotatedAt: copy.linkRotatedAt,
    hasLink: copy.linkDigest !== null,
    showPresence: false,
    rosterNumber: 0,
    members: [],
    documents: [],
    pendingRequests: 0,
    readonlyCopy: {
      takenAt: copy.snapshotAt,
      messages: copy.snapshotMessages,
      views: copy.views,
      lastViewedAt: copy.lastViewedAt,
      includeToolDetails: copy.includeToolDetails,
      operatorLabel: copy.operatorLabel,
      live: copy.live,
      access: copy.access,
      includeFiles: copy.includeFiles,
      files: copy.files,
      waitingFor: readonlyWaitingFor(readonlyContentOf(copy), copy.taken),
    },
    rev: copy.rev,
    createdAt: copy.createdAt,
    updatedAt: copy.updatedAt,
    endedAt: null,
  };
}

/** The copy's link for whoever may read it: a person's connection or an approved card. */
export function readonlyLinkFor(copy: ReadonlyCopyRecord, authority: ShareAuthority): string | null {
  return requireWidening(authority).ok ? deriveReadonlyLink(copy, resolveA2aExpectedOrigin()) : null;
}

function narrowing(authority: ShareAuthority, copy: ReadonlyCopyRecord) {
  return requireNarrowing(authority, { localSessionKey: copy.sessionKey, kind: "readonly", agentId: copy.agentId });
}

function liveCopy(shareId: string): ReadonlyCopyRecord | null {
  const copy = getReadonlyCopy(shareId);
  return copy && copy.state === "active" ? copy : null;
}

/**
 * One change at a time per copy: Update copy, a Live refresh and End each
 * read the row and take or delete under this, so a refresh that started before
 * the operator turned something off can never put back what they removed, and
 * two takes never race for the folder.
 */
const copyLocks = new Map<string, Promise<unknown>>();

function withCopyLock<T>(localId: string, work: () => Promise<T>): Promise<T> {
  const held = copyLocks.get(localId) ?? Promise.resolve();
  const next = held.then(work, work);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  copyLocks.set(localId, settled);
  void settled.then(() => {
    if (copyLocks.get(localId) === settled) {
      copyLocks.delete(localId);
    }
  });
  return next;
}

export type ReadonlyCreateInput = {
  sessionKey: string;
  /** The page's title an approved card named; otherwise the chat's title. */
  name?: string;
  expiresInDays?: number | null;
  includeToolDetails?: boolean;
  operatorLabel?: ReadonlyOperatorLabel;
  live?: boolean;
  access?: ReadonlyAccess;
  includeFiles?: boolean;
  files?: ReadonlyFilePick[] | null;
};

/** Make a read-only copy of a chat now: widening. Answers its view and its link. */
export async function createReadonlyShare(
  authority: ShareAuthority,
  input: ReadonlyCreateInput,
  now: number = Date.now(),
  deps?: TakeReadonlyDeps,
): Promise<ReadonlyResult<{ view: ShareView; link: string | null }>> {
  const allowed = requireWidening(authority);
  if (!allowed.ok) {
    return allowed;
  }
  const agentId = parseAgentSessionKey(input.sessionKey)?.agentId;
  if (!agentId) {
    return { ok: false, code: "share_not_found", message: "No such chat." };
  }
  if (!resolveA2aExpectedOrigin()) {
    return {
      ok: false,
      code: "no_public_address",
      message: "This instance has no public address a reader could open.",
    };
  }
  const localId = randomUUID();
  const linkDigest = mintReadonlyDigest(localId, 0);
  if (!linkDigest) {
    return { ok: false, code: "link_unavailable", message: "The link secret cannot be read on this instance." };
  }
  const includeToolDetails = input.includeToolDetails === true;
  const operatorLabel = input.operatorLabel ?? "name";
  const live = input.live === true;
  const includeFiles = input.includeFiles === true;
  const files = input.files ?? null;
  const taken = await takeReadonlySnapshot(
    {
      localId,
      sessionKey: input.sessionKey,
      agentId,
      includeToolDetails,
      operatorLabel,
      ...(input.name ? { title: input.name } : {}),
      live,
      includeFiles,
      files,
      now,
    },
    deps,
  );
  if (!taken.ok) {
    return taken;
  }
  try {
    await insertReadonlyCopy({
      localId,
      sessionKey: input.sessionKey,
      agentId,
      name: taken.taken.title,
      linkDigest,
      expiresAt: expiryFromDays(input.expiresInDays ?? null, now),
      includeToolDetails,
      operatorLabel,
      live,
      access: input.access ?? "anyone",
      includeFiles,
      files,
      taken: readonlyContentOf({ includeToolDetails, operatorLabel, includeFiles, files }),
      snapshotAt: taken.taken.takenAt,
      snapshotMessages: taken.taken.messages,
      now,
    });
  } catch (error) {
    await deleteReadonlySnapshot(localId);
    throw error;
  }
  const copy = getReadonlyCopy(localId);
  if (!copy) {
    await deleteReadonlySnapshot(localId);
    return { ok: false, code: "share_not_found", message: "The copy could not be recorded." };
  }
  emitSharesChanged({ shareId: localId, sessionKey: input.sessionKey });
  return { ok: true, view: readonlyShareView(copy, now), link: readonlyLinkFor(copy, authority) };
}

export type ReadonlyUpdateInput = {
  shareId: string;
  includeToolDetails?: boolean;
  operatorLabel?: ReadonlyOperatorLabel;
  expiresInDays?: number | null;
  /** Live follows the chat; Copy freezes it at this moment. Either takes the copy again now. */
  live?: boolean;
  access?: ReadonlyAccess;
  includeFiles?: boolean;
  files?: ReadonlyFilePick[] | null;
};

/** Update copy is the change that names no setting at all. */
function namesNoSetting(input: ReadonlyUpdateInput): boolean {
  return (
    input.includeToolDetails === undefined &&
    input.operatorLabel === undefined &&
    input.expiresInDays === undefined &&
    input.live === undefined &&
    input.access === undefined &&
    input.includeFiles === undefined &&
    input.files === undefined
  );
}

/**
 * A change to a copy's settings, or "Update copy" (a change that names none):
 * the settings given are kept, and the copy is taken again only as
 * `retake-rule.ts` says. Update copy and a switch between Copy and Live take a
 * new snapshot of the chat as it is now; a Copy keeps its snapshot through a
 * change of who can open it, its expiry or what readers see: what shows them
 * less is trimmed from the stored snapshot at once, what shows them more waits
 * for Update copy. Widening, since it can publish more of the chat. The link
 * and the count of views stay.
 */
export async function updateReadonlyShare(
  authority: ShareAuthority,
  input: ReadonlyUpdateInput,
  now: number = Date.now(),
  deps?: TakeReadonlyDeps,
): Promise<ReadonlyResult<{ view: ShareView }>> {
  const allowed = requireWidening(authority);
  if (!allowed.ok) {
    return allowed;
  }
  return await withCopyLock(input.shareId, () => updateLocked(input, now, deps));
}

async function updateLocked(
  input: ReadonlyUpdateInput,
  now: number,
  deps?: TakeReadonlyDeps,
): Promise<ReadonlyResult<{ view: ShareView }>> {
  const copy = liveCopy(input.shareId);
  if (!copy) {
    return NOT_FOUND;
  }
  const settings = {
    includeToolDetails: input.includeToolDetails ?? copy.includeToolDetails,
    operatorLabel: input.operatorLabel ?? copy.operatorLabel,
    live: input.live ?? copy.live,
    access: input.access ?? copy.access,
    includeFiles: input.includeFiles ?? copy.includeFiles,
    files: input.files !== undefined ? input.files : copy.files,
  };
  const retaking = retakesOnUpdate(copy, settings, namesNoSetting(input));
  let snapshot: Pick<ReadonlyCopyPatch, "taken" | "snapshotAt" | "snapshotMessages"> | null = null;
  let wrote = retaking;
  if (retaking) {
    const taken = await retake(copy, settings, now, deps);
    if (!taken.ok) {
      return taken;
    }
    snapshot = {
      taken: readonlyContentOf(settings),
      snapshotAt: taken.taken.takenAt,
      snapshotMessages: taken.taken.messages,
    };
  } else {
    // A copy from before `taken` was kept was taken with the row's settings as they stood.
    const taken = copy.taken ?? readonlyContentOf(copy);
    // What shows readers less applies to the stored snapshot now; what shows them more waits.
    const narrowing = narrowingOf(taken, settings);
    if (narrowing) {
      wrote = true;
      snapshot = {
        taken: await narrowStoredReadonlySnapshot(copy.localId, narrowing, deps?.secretValues ?? readonlySecretValues),
      };
    } else if (copy.taken === null) {
      snapshot = { taken };
    }
  }
  if (settings.access !== copy.access) {
    // A change of who may open it ends every signed-in reader's way in.
    forgetReadonlySessions(copy.localId);
  }
  const updated = await updateReadonlyCopy(
    copy.localId,
    {
      ...settings,
      ...snapshot,
      ...(input.expiresInDays !== undefined ? { expiresAt: expiryFromDays(input.expiresInDays, now) } : {}),
    },
    now,
  );
  if (!updated || updated.state !== "active") {
    // Ended while the snapshot was being taken or narrowed: the snapshot just put in place goes too.
    if (wrote) {
      await deleteReadonlySnapshot(copy.localId);
    }
    return NOT_FOUND;
  }
  emitSharesChanged({ shareId: copy.localId, sessionKey: copy.sessionKey });
  return { ok: true, view: readonlyShareView(updated, now) };
}

type ReadonlySettings = Pick<
  ReadonlyCopyRecord,
  "includeToolDetails" | "operatorLabel" | "live" | "access" | "includeFiles" | "files"
>;

/** Take a copy again with these settings, through the same rules every time. */
function retake(copy: ReadonlyCopyRecord, settings: ReadonlySettings, now: number, deps?: TakeReadonlyDeps) {
  return takeReadonlySnapshot(
    {
      localId: copy.localId,
      sessionKey: copy.sessionKey,
      agentId: copy.agentId,
      includeToolDetails: settings.includeToolDetails,
      operatorLabel: settings.operatorLabel,
      title: copy.name,
      live: settings.live,
      includeFiles: settings.includeFiles,
      files: settings.files,
      now,
    },
    deps,
  );
}

/**
 * Live: take a copy that follows its chat again, with its own settings, after
 * a turn there ended (`live.ts`). The operator chose Live, so this needs no
 * authority of its own; a copy that is no longer Live, or is gone, is left as
 * it is. The link, the views and every setting stay.
 */
export async function refreshLiveReadonlyCopy(
  localId: string,
  now: number = Date.now(),
  deps?: TakeReadonlyDeps,
): Promise<void> {
  await withCopyLock(localId, () => refreshLocked(localId, now, deps));
}

async function refreshLocked(localId: string, now: number, deps?: TakeReadonlyDeps): Promise<void> {
  const copy = liveCopy(localId);
  if (!copy || !copy.live) {
    return;
  }
  const taken = await retake(copy, copy, now, deps);
  if (!taken.ok) {
    return;
  }
  const updated = await updateReadonlyCopy(
    copy.localId,
    { taken: readonlyContentOf(copy), snapshotAt: taken.taken.takenAt, snapshotMessages: taken.taken.messages },
    now,
  );
  if (!updated || updated.state !== "active") {
    await deleteReadonlySnapshot(copy.localId);
    return;
  }
  emitSharesChanged({ shareId: copy.localId, sessionKey: copy.sessionKey });
}

/** New link: narrowing. The old link stops at once; the snapshot and its views stay. */
export async function rotateReadonlyShare(
  authority: ShareAuthority,
  input: { shareId: string },
  now: number = Date.now(),
): Promise<ReadonlyResult<{ view: ShareView; link: string | null }>> {
  const copy = liveCopy(input.shareId);
  if (!copy) {
    return NOT_FOUND;
  }
  const allowed = narrowing(authority, copy);
  if (!allowed.ok) {
    return allowed;
  }
  const generation = copy.linkGeneration + 1;
  const linkDigest = mintReadonlyDigest(copy.localId, generation);
  if (!linkDigest) {
    return { ok: false, code: "link_unavailable", message: "The link secret cannot be read on this instance." };
  }
  const updated = await updateReadonlyCopy(
    copy.localId,
    { linkDigest, linkGeneration: generation, linkRotatedAt: now },
    now,
  );
  if (!updated) {
    return NOT_FOUND;
  }
  emitSharesChanged({ shareId: copy.localId, sessionKey: copy.sessionKey });
  return { ok: true, view: readonlyShareView(updated, now), link: readonlyLinkFor(updated, authority) };
}

async function removeCopy(copy: ReadonlyCopyRecord): Promise<void> {
  forgetReadonlySessions(copy.localId);
  // The row first: from this moment the link resolves to nothing, whatever the folder's fate.
  await deleteReadonlyCopyRow(copy.localId);
  await deleteReadonlySnapshot(copy.localId);
  emitSharesChanged({ shareId: copy.localId, sessionKey: copy.sessionKey });
}

/** End: narrowing. The copy is deleted, snapshot and row; the answer is its last view, marked ended. */
export async function endReadonlyShare(
  authority: ShareAuthority,
  input: { shareId: string },
  now: number = Date.now(),
): Promise<ReadonlyResult<{ view: ShareView }>> {
  const copy = getReadonlyCopy(input.shareId);
  if (!copy) {
    return NOT_FOUND;
  }
  const allowed = narrowing(authority, copy);
  if (!allowed.ok) {
    return allowed;
  }
  await withCopyLock(copy.localId, () => removeCopy(copy));
  return { ok: true, view: { ...readonlyShareView(copy, now), state: "ended", hasLink: false, endedAt: now } };
}

/**
 * The sweep's part: copies past their expiry are deleted like an ended one,
 * and any snapshot folder no copy owns any more (a crash, an End racing an
 * Update) goes too. Answers how many copies expired.
 */
export async function sweepExpiredReadonlyCopies(now: number = Date.now()): Promise<number> {
  const expired = listExpiredReadonlyCopies(now);
  for (const copy of expired) {
    await removeCopy(copy);
  }
  await removeReadonlyLeftovers((localId) => getReadonlyCopy(localId) !== null, now);
  return expired.length;
}
