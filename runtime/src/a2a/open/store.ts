/**
 * A public link's row: one owner of "is this open, and why is it not".
 *
 * A public link is a share of kind `agent` (private-repo/1p/plans/shared-documents/ D13, the
 * fold): the `shares` row holds what every share has (its id, its name, the
 * agent, the owner, the link's digest and rotation), and `share_agent_links`
 * holds the link's own state, grant, terms and counters, keyed by the share's
 * local id and unique per publication. `share_agent_conversations` holds the
 * per-conversation turn count. Ending a link deletes its share row and both
 * cascade. Nothing here creates or alters a table: `player-one-db/schema.ts`
 * (through `share-kinds-schema.ts`) is the one migration owner.
 *
 * THE TOKEN IS NEVER STORED, only its hash, in the share row's UNIQUE
 * `link_digest`, so the open route's lookup is one index probe. A `pending`
 * link has no digest yet, and SQLite treats NULLs as distinct in a unique
 * index, so several of them can coexist.
 *
 * THE CAPS ARE FLAT COLUMNS AND THE TYPE IS NESTED, with one mapping table
 * between them, because thirteen numbers read as `caps.dailyAllowance` at every
 * call site and as thirteen `cap_` columns in a schema an operator may one day
 * have to read with `sqlite3`. The mapping is the only place that knows both.
 *
 * One file past the usual size on purpose: the link row and its conversation
 * counts are written together by the acceptance point's one transaction.
 */

import type { DatabaseSync } from "node:sqlite";
import { runPlayerOneDbWrite } from "../../player-one-db/database.js";
import { insertShareRowInTransaction, runShareTransaction } from "../../sharing/store.js";
import { db, optionalNumber, optionalText, type Row } from "../store/rows.js";
import { a2aOpenLimitMet } from "./limits.js";
import {
  A2A_OPEN_CAP_KEYS,
  A2A_OPEN_DEFAULT_CAPS,
  isA2aOpenPublicationState,
  isA2aOpenSuspensionReason,
  type A2aOpenCaps,
  type A2aOpenPublication,
  type A2aOpenSettingsPatch,
  type A2aOpenSuspensionReason,
} from "./types.js";

/** Cap key to column, and nothing else in this file knows both spellings. */
const CAP_COLUMNS: Record<keyof A2aOpenCaps, string> = {
  turnsPerConversation: "cap_turns_per_conversation",
  turnsPerMinutePerConversation: "cap_turns_per_minute_conversation",
  newConversationsPerHourPerAddress: "cap_new_conversations_per_hour_address",
  concurrentConversations: "cap_concurrent_conversations",
  newConversationsPerMinute: "cap_new_conversations_per_minute",
  turnsPerMinute: "cap_turns_per_minute",
  concurrentStreams: "cap_concurrent_streams",
  concurrentStreamsPerAddress: "cap_concurrent_streams_per_address",
  roundTripCeiling: "cap_round_trip_ceiling",
  streamDeadlineMs: "cap_stream_deadline_ms",
  dailyAllowance: "cap_daily_allowance",
  retentionDays: "cap_retention_days",
};

/** The columns the migration creates, in the order the insert writes them. */
export const A2A_OPEN_CAP_COLUMNS: Readonly<Record<keyof A2aOpenCaps, string>> = CAP_COLUMNS;

/**
 * The stored allowlist, or NULL when the column will not read.
 *
 * Three states, not two: unset, a list, and unreadable. Collapsing the third
 * into the first was the fail-OPEN direction, because the column only ever
 * narrows what may reach the endpoint, so an unparseable value becoming `[]`
 * reads as "any origin" for the one browser control an operator set
 * deliberately. The caller refuses instead.
 */
function parseOriginAllowlist(value: unknown): string[] | null {
  if (value === null || value === undefined) {
    return [];
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      return null;
    }
    const entries = parsed.filter((entry): entry is string => typeof entry === "string" && !!entry);
    // A list that was an array of something else is not an empty list either.
    return entries.length === parsed.length ? entries : null;
  } catch {
    return null;
  }
}

/**
 * The caps on a row, with a NULL column meaning what the type says it means.
 *
 * For a business limit that is "no limit", and the default is also null, so the
 * fallback and the stored value agree. For a guard it is "this build knows a
 * number and the row does not", which is the pre-existing behaviour and the
 * only safe one: a guard read as absent would be a guard that stopped guarding.
 */
function capsFromRow(row: Row): A2aOpenCaps {
  const caps = { ...A2A_OPEN_DEFAULT_CAPS };
  const capWrites = caps as Record<string, number | null>;
  for (const key of A2A_OPEN_CAP_KEYS) {
    capWrites[key] = optionalNumber(row[CAP_COLUMNS[key]]) ?? A2A_OPEN_DEFAULT_CAPS[key];
  }
  return caps;
}

/**
 * A stored open publication, or null when its state is one this build does not
 * recognise.
 *
 * Null rather than a coerced default, for the reason `rowToGrant` refuses: this
 * row decides whether a stranger reaches an agent, and an unreadable
 * authorization-adjacent row must fail closed.
 */
export function rowToA2aOpenPublication(row: Row): A2aOpenPublication | null {
  const state = row.link_state;
  if (!isA2aOpenPublicationState(state)) {
    return null;
  }
  const suspensionReason = row.suspension_reason;
  return {
    shareId: String(row.share_id),
    publicationId: String(row.publication_id),
    state,
    grantId: optionalText(row.grant_id),
    tokenHash: optionalText(row.link_digest),
    tokenRotatedAtMs: optionalNumber(row.link_rotated_at),
    caps: capsFromRow(row),
    counters: {
      conversations: optionalNumber(row.counter_conversations) ?? 0,
      turnsUsed: optionalNumber(row.counter_turns_used) ?? 0,
      refusals: optionalNumber(row.counter_refusals) ?? 0,
      lastRefusalReason: optionalText(row.last_refusal_reason),
      lastRefusalAtMs: optionalNumber(row.last_refusal_at),
    },
    originAllowlist: parseOriginAllowlist(row.origin_allowlist_json) ?? [],
    originAllowlistUnreadable: parseOriginAllowlist(row.origin_allowlist_json) === null,
    visitorNotice: optionalText(row.visitor_notice),
    restoreWithheldTools: Number(row.restore_withheld_tools) === 1,
    ...(isA2aOpenSuspensionReason(suspensionReason) ? { suspensionReason } : {}),
    suspendedAtMs: optionalNumber(row.suspended_at),
    allowanceWindowStartedAtMs: optionalNumber(row.allowance_window_started_at),
    openedAtMs: optionalNumber(row.opened_at),
    createdAtMs: Number(row.created_at),
    updatedAtMs: Number(row.updated_at),
  };
}

/**
 * The link row with the share columns it reads. The share's own `state`,
 * `created_at` and `updated_at` are left out so the link's are the ones read.
 */
const SELECT_LINK = `SELECT l.*, s.share_id AS share_id, s.link_digest AS link_digest,
                            s.link_rotated_at AS link_rotated_at, s.link_generation AS link_generation
                       FROM share_agent_links l
                       JOIN shares s ON s.local_id = l.share_local_id
                      WHERE s.kind = 'agent'`;

export function getA2aOpenPublication(publicationId: string): A2aOpenPublication | null {
  const row = db().prepare(`${SELECT_LINK} AND l.publication_id = ?`).get(publicationId) as Row | undefined;
  return row ? rowToA2aOpenPublication(row) : null;
}

/** The public link a share id names, or null when that share is not one. */
export function getA2aOpenPublicationByShareId(shareId: string): A2aOpenPublication | null {
  const row = db().prepare(`${SELECT_LINK} AND s.share_id = ? AND s.role = 'owner'`).get(shareId) as Row | undefined;
  return row ? rowToA2aOpenPublication(row) : null;
}

/** The share row's link generation for a link, for the derivation that mints its token. */
export function getA2aOpenLinkGeneration(publicationId: string): number | null {
  const row = db().prepare(`${SELECT_LINK} AND l.publication_id = ?`).get(publicationId) as Row | undefined;
  return row ? Number(row.link_generation ?? 0) : null;
}

/**
 * The open publication a token names, by hash.
 *
 * The whole admission path starts here, and it takes a HASH rather than a token
 * so that no caller of this module can accidentally put the credential into a
 * query it then logs.
 */
export function findA2aOpenPublicationByTokenHash(tokenHash: string): A2aOpenPublication | null {
  if (!tokenHash) {
    return null;
  }
  // A live share only: an ended agent share is deleted, so the state is the
  // second lock on a door the first already shut.
  const row = db().prepare(`${SELECT_LINK} AND s.state = 'active' AND s.link_digest = ?`).get(tokenHash) as
    | Row
    | undefined;
  return row ? rowToA2aOpenPublication(row) : null;
}

export function listA2aOpenPublications(): A2aOpenPublication[] {
  const rows = db().prepare(`${SELECT_LINK} ORDER BY l.created_at ASC`).all() as Row[];
  return rows.flatMap((row) => {
    const open = rowToA2aOpenPublication(row);
    return open ? [open] : [];
  });
}

/**
 * Write the row of a link being opened, before its grant and token exist.
 *
 * `pending`, with no grant and no token, which is what makes it admit nobody:
 * there is no row for the route to find by hash and no grant for anything to
 * check, so the state is a label on a thing that is already inert rather than
 * the only thing standing between a stranger and an agent.
 */
/** The share row a public link is, as the lifecycle mints it (this instance owns every one). */
export type A2aOpenShareRow = {
  shareId: string;
  /** The publication's display name, or the agent id: what the page lists. */
  name: string;
  agentId: string;
  ownerKeyId: string;
  ownerPublicKey: string;
  ownerAddress: string;
};

export async function createPendingA2aOpenPublication(params: {
  publicationId: string;
  share: A2aOpenShareRow;
  caps: A2aOpenCaps;
  originAllowlist?: readonly string[];
  visitorNotice?: string;
  now?: () => number;
}): Promise<A2aOpenPublication> {
  const now = (params.now ?? Date.now)();
  const capColumns = A2A_OPEN_CAP_KEYS.map((key) => CAP_COLUMNS[key]);
  // A null cap is written as SQL NULL, which is how "no limit" survives a
  // restart. Only the three business limits can be null; a guard is a number.
  const capValues = A2A_OPEN_CAP_KEYS.map((key) => params.caps[key]);
  // The share row and its link in one transaction: neither exists without the other.
  await runShareTransaction((database) => {
    insertShareRowInTransaction(database, {
      localId: params.share.shareId,
      shareId: params.share.shareId,
      kind: "agent",
      role: "owner",
      state: "active",
      name: params.share.name,
      localSessionKey: null,
      askedFromSessionKey: null,
      agentId: params.share.agentId,
      linkDigest: null,
      // A public link does not expire (D14); its retention window is a term.
      expiresAt: null,
      selfParticipantId: null,
      ownerParticipantId: null,
      ownerKeyId: params.share.ownerKeyId,
      ownerPublicKey: params.share.ownerPublicKey,
      ownerAddress: params.share.ownerAddress,
      claimedSender: null,
      requestId: null,
      now,
    });
    database
      .prepare(
        `INSERT INTO share_agent_links
           (share_local_id, publication_id, link_state, origin_allowlist_json, visitor_notice, restore_withheld_tools,
            ${capColumns.join(", ")}, created_at, updated_at)
         VALUES (?, ?, 'pending', ?, ?, 0, ${capColumns.map(() => "?").join(", ")}, ?, ?)`,
      )
      .run(
        params.share.shareId,
        params.publicationId,
        params.originAllowlist && params.originAllowlist.length > 0
          ? JSON.stringify([...params.originAllowlist])
          : null,
        params.visitorNotice ?? null,
        ...capValues,
        now,
        now,
      );
  });
  const created = getA2aOpenPublication(params.publicationId);
  if (!created) {
    throw new Error("a2a open publication was inserted and could not be read back");
  }
  return created;
}

/**
 * Bump the share row's revision for a link, in the caller's transaction: every
 * write the page shows moves it (the counters do not, which is why they are
 * written without this).
 */
function bumpShareRev(database: DatabaseSync, publicationId: string, now: number): void {
  database
    .prepare(
      `UPDATE shares SET rev = rev + 1, updated_at = ?
        WHERE local_id = (SELECT share_local_id FROM share_agent_links WHERE publication_id = ?)`,
    )
    .run(now, publicationId);
}

/**
 * Move a proposal to open, with its grant and its token.
 *
 * Named `pending` in the WHERE clause on purpose: opening twice is not a way to
 * mint a second token for a link that is already live, and a row somebody
 * suspended does not come back this way.
 */
export async function markA2aOpenPublicationOpen(params: {
  publicationId: string;
  grantId: string;
  tokenHash: string;
  now?: () => number;
}): Promise<A2aOpenPublication | null> {
  const now = (params.now ?? Date.now)();
  const landed = await runShareTransaction((database) => {
    const moved = database
      .prepare(
        `UPDATE share_agent_links
            SET link_state = 'open', grant_id = ?, opened_at = ?, updated_at = ?,
                suspension_reason = NULL, suspended_at = NULL
          WHERE publication_id = ? AND link_state = 'pending'`,
      )
      .run(params.grantId, now, now, params.publicationId);
    if (Number(moved.changes ?? 0) !== 1) {
      return false;
    }
    database
      .prepare(
        `UPDATE shares SET link_digest = ?, rev = rev + 1, updated_at = ?
          WHERE local_id = (SELECT share_local_id FROM share_agent_links WHERE publication_id = ?)`,
      )
      .run(params.tokenHash, now, params.publicationId);
    return true;
  });
  // CHECK THE WRITE LANDED, not that the row reads `open`. Two opens racing
  // each other both pass the `pending` check, so the loser's UPDATE matches
  // nothing -- and then reads the row the WINNER just opened. Comparing the
  // digest no longer tells them apart, because a derived token is the same for
  // both (Q12): the answer is whether THIS call's move matched the row, so the
  // loser is told the link changed under it and the operator one notice.
  const open = landed ? getA2aOpenPublication(params.publicationId) : null;
  return open?.state === "open" && open.tokenHash === params.tokenHash ? open : null;
}

/**
 * A new credential for a link that already exists.
 *
 * The old token stops working in the same write, which is what "give me a new
 * link" has to mean; ending the conversations the old one carried is the
 * caller's, because it is a grant-scoped act and this module does not reach
 * into the conversation store.
 */
export async function rotateA2aOpenPublicationTokenHash(params: {
  publicationId: string;
  tokenHash: string;
  /** The share row's new link generation, when the token is derived from it. */
  linkGeneration?: number;
  now?: () => number;
}): Promise<A2aOpenPublication | null> {
  const now = (params.now ?? Date.now)();
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE shares
            SET link_digest = ?, link_rotated_at = ?, link_generation = COALESCE(?, link_generation),
                rev = rev + 1, updated_at = ?
          WHERE local_id = (SELECT share_local_id FROM share_agent_links
                             WHERE publication_id = ? AND link_state IN ('open', 'suspended'))`,
      )
      .run(params.tokenHash, now, params.linkGeneration ?? null, now, params.publicationId),
  );
  return getA2aOpenPublication(params.publicationId);
}

/** The operator's edit: any cap, the allowlist, the notice, the tool switch. */
export async function updateA2aOpenPublicationSettings(params: {
  publicationId: string;
  patch: A2aOpenSettingsPatch;
  now?: () => number;
}): Promise<A2aOpenPublication | null> {
  const now = (params.now ?? Date.now)();
  const assignments: string[] = [];
  const values: Array<string | number | null> = [];
  for (const key of A2A_OPEN_CAP_KEYS) {
    const value = params.patch[key];
    // `undefined` leaves the column alone; `null` WRITES a null, which is how an
    // operator turns a limit off rather than merely declining to mention it.
    // Testing `typeof value === "number"` here is what dropped that edit
    // silently, so the two absences are told apart on purpose.
    if (value !== undefined) {
      assignments.push(`${CAP_COLUMNS[key]} = ?`);
      values.push(value);
    }
  }
  if (params.patch.originAllowlist !== undefined) {
    assignments.push("origin_allowlist_json = ?");
    values.push(params.patch.originAllowlist.length > 0 ? JSON.stringify([...params.patch.originAllowlist]) : null);
  }
  if (params.patch.visitorNotice !== undefined) {
    assignments.push("visitor_notice = ?");
    values.push(params.patch.visitorNotice === null ? null : params.patch.visitorNotice);
  }
  if (params.patch.restoreWithheldTools !== undefined) {
    assignments.push("restore_withheld_tools = ?");
    values.push(params.patch.restoreWithheldTools ? 1 : 0);
  }
  if (assignments.length === 0) {
    return getA2aOpenPublication(params.publicationId);
  }
  assignments.push("updated_at = ?");
  values.push(now, params.publicationId);
  await runShareTransaction((database) => {
    database.prepare(`UPDATE share_agent_links SET ${assignments.join(", ")} WHERE publication_id = ?`).run(...values);
    bumpShareRev(database, params.publicationId, now);
  });
  return getA2aOpenPublication(params.publicationId);
}

/**
 * Stop admitting, keep the conversations.
 *
 * A state on this row and NOT a revocation of the grant, because revocation is
 * terminal and ends every conversation with it; suspending is the switch an
 * operator flips when something looks wrong and has to be undoable.
 */
export async function suspendA2aOpenPublication(params: {
  publicationId: string;
  reason: A2aOpenSuspensionReason;
  now?: () => number;
}): Promise<A2aOpenPublication | null> {
  const now = (params.now ?? Date.now)();
  await runShareTransaction((database) => {
    database
      .prepare(
        `UPDATE share_agent_links
            SET link_state = 'suspended', suspension_reason = ?, suspended_at = ?, updated_at = ?
          WHERE publication_id = ? AND link_state = 'open'`,
      )
      .run(params.reason, now, now, params.publicationId);
    bumpShareRev(database, params.publicationId, now);
  });
  return getA2aOpenPublication(params.publicationId);
}

export async function resumeA2aOpenPublication(params: {
  publicationId: string;
  now?: () => number;
}): Promise<A2aOpenPublication | null> {
  const now = (params.now ?? Date.now)();
  await runShareTransaction((database) => {
    database
      .prepare(
        `UPDATE share_agent_links
            SET link_state = 'open', suspension_reason = NULL, suspended_at = NULL, updated_at = ?
          WHERE publication_id = ? AND link_state = 'suspended'`,
      )
      .run(now, params.publicationId);
    bumpShareRev(database, params.publicationId, now);
  });
  const open = getA2aOpenPublication(params.publicationId);
  return open?.state === "open" ? open : null;
}

export async function deleteA2aOpenPublication(publicationId: string): Promise<boolean> {
  if (!getA2aOpenPublication(publicationId)) {
    return false;
  }
  // The share row goes, and its link and conversations cascade with it.
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `DELETE FROM shares WHERE kind = 'agent'
            AND local_id = (SELECT share_local_id FROM share_agent_links WHERE publication_id = ?)`,
      )
      .run(publicationId),
  );
  return true;
}

/**
 * Add a batch of refusals to the row. Called by the tally's flush, never by a
 * request.
 *
 * A REQUEST MUST NOT REACH THIS. Counting a refusal with a database write meant
 * a refusal on a KNOWN token cost one `UPDATE` through the instance's single
 * write slot while a refusal on an unknown token cost nothing, ahead of every
 * cap: a stranger holding a real token for a suspended link bought a write per
 * request, and the difference was measurable from outside without a fine clock,
 * which says "this token is real". The tally is in memory and this is its flush.
 */
export async function addA2aOpenPublicationRefusals(params: {
  publicationId: string;
  count: number;
  reason: string;
  atMs: number;
}): Promise<void> {
  if (params.count <= 0) {
    return;
  }
  await runPlayerOneDbWrite(() =>
    db()
      .prepare(
        `UPDATE share_agent_links
            SET counter_refusals = counter_refusals + ?, last_refusal_reason = ?, last_refusal_at = ?, updated_at = ?
          WHERE publication_id = ?`,
      )
      .run(params.count, params.reason, params.atMs, params.atMs, params.publicationId),
  );
}

// ---------------------------------------------------------------------------
// The conversation: the primary cap bucket, and the one count that is durable
// ---------------------------------------------------------------------------

export type A2aOpenConversation = {
  /** `<grantId>:<peerContextId>`, the key `conversation/correlation.ts` mints. */
  contextKey: string;
  publicationId: string;
  turnsUsed: number;
  firstTurnAtMs?: number;
  lastTurnAtMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
  /**
   * The key the visitor's contact is filed under when its first message
   * declared a visitor id (`visitor-declaration.ts`): `v.<keyed digest>`, never
   * the id. Bound once, when the conversation is first counted, and never
   * changed after, so one conversation is one contact for its life. A contact
   * key and nothing else: no lookup that admits anything reads it.
   */
  visitorKey?: string;
};

function rowToA2aOpenConversation(row: Row): A2aOpenConversation {
  const visitorKey = optionalText(row.visitor_key);
  return {
    contextKey: String(row.context_key),
    publicationId: String(row.publication_id),
    turnsUsed: optionalNumber(row.turns_used) ?? 0,
    firstTurnAtMs: optionalNumber(row.first_turn_at),
    lastTurnAtMs: optionalNumber(row.last_turn_at),
    createdAtMs: Number(row.created_at),
    updatedAtMs: Number(row.updated_at),
    ...(visitorKey ? { visitorKey } : {}),
  };
}

export function getA2aOpenConversation(contextKey: string): A2aOpenConversation | null {
  const row = db().prepare("SELECT * FROM share_agent_conversations WHERE context_key = ?").get(contextKey) as
    | Row
    | undefined;
  return row ? rowToA2aOpenConversation(row) : null;
}

/** How long the allowance window runs from its first accepted turn. */
export const A2A_OPEN_ALLOWANCE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Which of the operator's own limits stopped a turn. */
export type A2aOpenTurnLimit = "turnsPerConversation" | "dailyAllowance";

export type A2aOpenTurnAcceptance =
  | {
      accepted: true;
      conversationTurnsUsed: number;
      /** The conversation's bound visitor key (`A2aOpenConversation.visitorKey`), when it has one. */
      visitorKey?: string;
    }
  | {
      accepted: false;
      /** `unknown_publication` when the open row has gone: fails closed. */
      reason: A2aOpenTurnLimit | "unknown_publication";
      /** When a spent daily allowance starts again. */
      resetsAtMs?: number;
    };

/**
 * THE ACCEPTANCE POINT'S ONE WRITE: may this turn run, and if so count it.
 *
 * One transaction, so the check and the spend are one fact. Two visitors (or
 * one visitor in two tabs) racing the last turn of an allowance cannot both
 * pass a check and then both count, which is what a read followed by a write
 * would allow. `BEGIN IMMEDIATE` is the first act, as `runPlayerOneDbWrite` asks.
 *
 * A REFUSAL HERE WRITES NOTHING. A met limit rolls back before any counter
 * moves, so it neither spends a turn nor restarts the window: asking again
 * when the limit is met costs a visitor nothing and buys them nothing.
 *
 * THE LIMITS ARE READ OFF THE ROW, inside the transaction, and not taken from
 * the caller. The row is the authority, and an operator who has just raised a
 * limit is obeyed by the next message rather than by the next admission.
 *
 * NULL NEVER REFUSES AND STILL COUNTS (operator ruling, 2026-09-20). The page
 * shows an operator what their link is doing whether or not they bounded it.
 *
 * The window is a rolling twenty-four hours from the first accepted turn, not
 * a calendar day, and it rolls whether or not an allowance is set, because the
 * page's counters are scoped to it either way.
 */
export async function acceptA2aOpenTurn(params: {
  contextKey: string;
  publicationId: string;
  /**
   * A first message's declared visitor key. Bound to the conversation when
   * this turn creates its row, and ignored for a conversation that already has
   * one: the answer carries the key the conversation is bound to.
   */
  visitorKey?: string;
  now?: () => number;
}): Promise<A2aOpenTurnAcceptance> {
  const now = (params.now ?? Date.now)();
  return await runPlayerOneDbWrite((): A2aOpenTurnAcceptance => {
    const database = db();
    database.exec("BEGIN IMMEDIATE");
    try {
      const verdict = decideAndCountA2aOpenTurn(params.contextKey, params.publicationId, params.visitorKey, now);
      database.exec(verdict.accepted ? "COMMIT" : "ROLLBACK");
      return verdict;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  });
}

function decideAndCountA2aOpenTurn(
  contextKey: string,
  publicationId: string,
  visitorKey: string | undefined,
  now: number,
): A2aOpenTurnAcceptance {
  const open = getA2aOpenPublication(publicationId);
  if (!open) {
    return { accepted: false, reason: "unknown_publication" };
  }
  const conversation = getA2aOpenConversation(contextKey);
  const conversationTurnsUsed = conversation?.turnsUsed ?? 0;
  if (a2aOpenLimitMet(conversationTurnsUsed, open.caps.turnsPerConversation)) {
    return { accepted: false, reason: "turnsPerConversation" };
  }
  const windowStartedAtMs = open.allowanceWindowStartedAtMs;
  const windowLive = windowStartedAtMs !== undefined && now - windowStartedAtMs < A2A_OPEN_ALLOWANCE_WINDOW_MS;
  if (windowLive && a2aOpenLimitMet(open.counters.turnsUsed, open.caps.dailyAllowance)) {
    return { accepted: false, reason: "dailyAllowance", resetsAtMs: windowStartedAtMs + A2A_OPEN_ALLOWANCE_WINDOW_MS };
  }

  // The visitor key goes in with the row and nowhere else: the update arm leaves it.
  db()
    .prepare(
      `INSERT INTO share_agent_conversations
         (context_key, publication_id, turns_used, first_turn_at, last_turn_at, created_at, updated_at, visitor_key)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?)
       ON CONFLICT(context_key) DO UPDATE SET
         turns_used = turns_used + 1,
         last_turn_at = excluded.last_turn_at,
         updated_at = excluded.updated_at`,
    )
    .run(contextKey, publicationId, now, now, now, now, visitorKey ?? null);
  // A window that has run out starts again with this turn as its first.
  const newConversation = conversation ? 0 : 1;
  db()
    .prepare(
      `UPDATE share_agent_links
          SET counter_turns_used = ?, counter_conversations = ?, allowance_window_started_at = ?, updated_at = ?
        WHERE publication_id = ?`,
    )
    .run(
      (windowLive ? open.counters.turnsUsed : 0) + 1,
      (windowLive ? open.counters.conversations : 0) + newConversation,
      windowLive ? windowStartedAtMs : now,
      now,
      publicationId,
    );
  // WRITE-ONCE: the key the row was created with, or the one this turn just
  // bound. A later message's declaration never moves a conversation.
  const boundKey = conversation ? conversation.visitorKey : visitorKey;
  return {
    accepted: true,
    conversationTurnsUsed: conversationTurnsUsed + 1,
    ...(boundKey ? { visitorKey: boundKey } : {}),
  };
}

/**
 * Does this visitor have a live conversation on this publication in any chat
 * but `excludingSessionKey`? For the contact cleanup: a contact keyed on a
 * declared visitor id is shared by that visitor's conversations, so it goes
 * only with the last of them (`conversation/contact-cleanup.ts`).
 *
 * One probe of `idx_share_agent_conversations_visitor`, joined to each match's
 * conversation row by primary key.
 */
export function hasOtherLiveA2aOpenVisitorConversation(params: {
  publicationId: string;
  visitorKey: string;
  excludingSessionKey: string;
}): boolean {
  return (
    db()
      .prepare(
        `SELECT 1 FROM share_agent_conversations o
           JOIN a2a_contexts c ON c.context_key = o.context_key
          WHERE o.publication_id = ? AND o.visitor_key = ?
            AND c.state = 'active' AND c.local_session_key != ?
          LIMIT 1`,
      )
      .get(params.publicationId, params.visitorKey, params.excludingSessionKey) !== undefined
  );
}

/**
 * Forget every conversation of one publication.
 *
 * Called where the conversations themselves end: closing the link, and rotating
 * its address. Leaving the counts behind would charge a new visitor for an old
 * one's turns the day a context key were ever reused.
 */
export async function deleteA2aOpenConversations(publicationId: string): Promise<number> {
  const result = await runPlayerOneDbWrite(() =>
    db().prepare("DELETE FROM share_agent_conversations WHERE publication_id = ?").run(publicationId),
  );
  return Number((result as { changes?: number } | undefined)?.changes ?? 0);
}
