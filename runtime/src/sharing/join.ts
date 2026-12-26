/**
 * Asking to join a share from a pasted link (the joiner's side; D1, Q3, Q9;
 * findings 1, 2, 4 and 22).
 *
 * The link is read under the one rule, the agent must be able to hold a share,
 * the ask goes signed to the link's origin with this instance's public address,
 * and the answer is checked before anything is written: the owner key is its
 * id, it is not this instance, and the share id it names is not one this
 * instance holds under another owner key or as the owner (`share_conflict`),
 * nor one whose folder would coincide with a held share's
 * (`duplicate_share_tag`). A row already held for the same owner key and id is
 * the same share: an `asked` row is the answer, and a `refused`, `left`,
 * `removed` or `expired` row is reset to `asked`, so a person can rejoin. An
 * `ended` one stays as it is: its owner closed it.
 *
 * An ask repeated while the first still waits says so, in its answer
 * (`alreadyAsked`) and in the chat, under a key of its own: the owner answers
 * it with the same request id, so a line keyed on that alone would be taken for
 * the first ask's and not written (the sharing log, 2026-10-27).
 */

import { randomUUID } from "node:crypto";
import { resolveA2aExpectedOrigin } from "../a2a/http/request-url.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { deriveA2aPeerKeyId } from "../a2a/store/peers.js";
import { resolveShareAgent } from "./agent.js";
import { postShareAsk } from "./client.js";
import { emitSharesChanged } from "./events.js";
import { parseShareLink } from "./link.js";
import { appendShareNotice } from "./notices.js";
import { recordJoinAskInTransaction } from "./operator-join.js";
import { collidesWithHeldShareTag } from "./roster-receive.js";
import { shareAgentName } from "./self-profile.js";
import type { ShareRecord } from "./store-rows.js";
import {
  findShareByOwnerAndWireId,
  getShareByLocalId,
  insertShareRowInTransaction,
  listSharesByWireId,
  runShareTransaction,
  updateShareInTransaction,
} from "./store.js";
import { SHARE_WIRE_VERSION, type ShareProfile, type ShareRefusal } from "./types.js";
import { readShareAskAnswer } from "./wire.js";

export type AskToJoinInput = {
  link: string;
  agentId: string | null;
  askedFromSessionKey: string | null;
  claimedSender: string | null;
  profile: ShareProfile;
  /** The operator's own ask (`operator-join.ts`); anything else is not. */
  byOperator?: boolean;
  now: number;
};

function refuse(code: ShareRefusal["code"], message: string): ShareRefusal {
  return { ok: false, code, message };
}

function keyIsItsId(publicKey: string, keyId: string): boolean {
  try {
    return deriveA2aPeerKeyId(publicKey) === keyId;
  } catch {
    return false;
  }
}

/** The joiner's ask. The caller has checked the authority (`requireWidening`). */
export async function askToJoinShare(
  input: AskToJoinInput,
): Promise<{ ok: true; share: ShareRecord; alreadyAsked?: true } | ShareRefusal> {
  const parsed = parseShareLink(input.link);
  if (!parsed.ok) {
    return parsed;
  }
  const own = resolveA2aExpectedOrigin();
  if (!own) {
    return refuse("no_public_address", "This instance has no public address another instance can reach.");
  }
  if (parsed.link.origin === own) {
    return refuse("own_share", "That link is one of this instance's own shares.");
  }
  const agent = resolveShareAgent(input.agentId);
  if (!agent.ok) {
    return agent;
  }
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    return refuse("owner_unreachable", "This instance cannot read its own identity.");
  }
  const result = await postShareAsk({
    origin: parsed.link.origin,
    token: parsed.link.token, // secret-scan-ok: read from the pasted link, not a literal
    body: {
      v: SHARE_WIRE_VERSION,
      publicKey: identity.identity.publicKey,
      address: own,
      profile: input.profile,
      agent: { name: shareAgentName(agent.agentId) },
      ...(input.claimedSender ? { claimedSender: input.claimedSender } : {}),
    },
  });
  if (!result.ok) {
    return refuse("owner_unreachable", "The share's instance could not be reached.");
  }
  const answer = readShareAskAnswer(result.body);
  if (!answer.ok || !keyIsItsId(answer.value.owner.publicKey, answer.value.owner.keyId)) {
    return refuse("bad_answer", "The share's instance answered something that is not a share.");
  }
  const owner = answer.value.owner;
  if (owner.keyId === identity.identity.keyId) {
    return refuse("own_share", "That link is one of this instance's own shares.");
  }
  const held = findShareByOwnerAndWireId(owner.keyId, answer.value.shareId);
  // Another owner key, or this instance as the owner, on this wire id (finding 1).
  const conflicting = listSharesByWireId(answer.value.shareId).filter(
    (row) => row !== held && row.localId !== held?.localId,
  );
  if (conflicting.length > 0 || held?.role === "owner") {
    return refuse("share_conflict", "This instance already holds a share with that id from somebody else.");
  }
  const localId = held?.localId ?? randomUUID();
  const alreadyAsked = held?.state === "asked";
  if (!held && collidesWithHeldShareTag({ localId, ownerKeyId: owner.keyId, shareId: answer.value.shareId })) {
    return refuse("duplicate_share_tag", "That share would share a folder with one this instance holds.");
  }
  if (held && (held.state === "active" || held.state === "ended")) {
    return { ok: true, share: held };
  }
  if (held) {
    await runShareTransaction((database) => {
      updateShareInTransaction(
        database,
        held.localId,
        {
          state: "asked",
          requestId: answer.value.requestId,
          ownerAddress: parsed.link.origin,
          askedFromSessionKey: input.askedFromSessionKey,
          agentId: agent.agentId,
          claimedSender: input.claimedSender,
          // The date it had is the old membership's: the owner's roster brings the share's own.
          expiresAt: null,
          endedAt: null,
          // What the last leave still owed the owner, or had settled: a leave after this ask is a new one to tell.
          leaveAttempts: 0,
          leaveNextAt: null,
          leaveSettledAt: null,
        },
        input.now,
      );
      recordJoinAskInTransaction(database, held.localId, input.byOperator === true, input.now);
    });
  } else {
    await runShareTransaction((database) => {
      insertShareRowInTransaction(database, {
        localId,
        shareId: answer.value.shareId,
        kind: "files",
        role: "member",
        state: "asked",
        name: "",
        localSessionKey: null,
        askedFromSessionKey: input.askedFromSessionKey,
        agentId: agent.agentId,
        linkDigest: null,
        expiresAt: null,
        selfParticipantId: null,
        ownerParticipantId: null,
        ownerKeyId: owner.keyId,
        ownerPublicKey: owner.publicKey,
        ownerAddress: parsed.link.origin,
        claimedSender: input.claimedSender,
        requestId: answer.value.requestId,
        now: input.now,
      });
      recordJoinAskInTransaction(database, localId, input.byOperator === true, input.now);
    });
  }
  const share = getShareByLocalId(localId);
  if (!share) {
    return refuse("share_not_found", "The share could not be recorded.");
  }
  const host = JSON.stringify(new URL(share.ownerAddress).host);
  await appendShareNotice({
    sessionKey: input.askedFromSessionKey,
    event: "asked",
    shareId: share.shareId,
    shareName: share.name,
    by: "operator",
    detail: alreadyAsked ? `already asked; still waiting for ${host}` : `waiting for ${host}`,
    idempotencyKey: alreadyAsked
      ? `share-notice:${share.shareId}:asked-again:${input.askedFromSessionKey ?? "none"}:${input.now}`
      : // The row's `rev` too, which every ask moves: the owner can answer a later ask with the same request id.
        `share-notice:${share.shareId}:asked:${answer.value.requestId}:${share.rev}`,
    now: input.now,
  });
  emitSharesChanged({ shareId: share.shareId, sessionKey: input.askedFromSessionKey });
  return alreadyAsked ? { ok: true, share, alreadyAsked: true } : { ok: true, share };
}
