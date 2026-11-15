/**
 * The owner's acts that make or widen a share: create, add documents, and the
 * settings update (D4, D8, A20, A21, Q9). Each is called by the service after
 * its authority check; each writes in one transaction, moves the roster number
 * only when the roster's content changed, signs and pushes it, writes its
 * notice and emits `shares.changed`.
 */

import { randomUUID } from "node:crypto";
import { resolveA2aExpectedOrigin } from "../a2a/http/request-url.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { readPanels } from "../panels/store.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { resolveShareAgent } from "./agent.js";
import { expiryFromDays } from "./decide.js";
import { startShareDeliveries } from "./deliveries.js";
import { admitShareDocuments, fileTabSource, type AdmittedShareDocument } from "./documents.js";
import { emitSharesChanged } from "./events.js";
import { mintShareLinkDigest } from "./link.js";
import { appendShareNotice } from "./notices.js";
import { publishShareRoster } from "./roster-push.js";
import { shareAgentName, shareSelfProfile } from "./self-profile.js";
import { insertShareDocumentInTransaction, listShareDocuments } from "./store-documents.js";
import { bumpRosterNumberInTransaction, insertRosterRowInTransaction } from "./store-roster.js";
import type { ShareRecord } from "./store-rows.js";
import { insertShareRowInTransaction, runShareTransaction } from "./store.js";
import { SHARE_DEFAULT_EXPIRY_DAYS, SHARE_MAX_DOCUMENTS, type ShareRefusal } from "./types.js";
import { readShareName, SHARE_NAME_RULE } from "./wire.js";

function refuse(code: ShareRefusal["code"], message: string): ShareRefusal {
  return { ok: false, code, message };
}

async function admitTabs(
  sessionKey: string,
  agentId: string,
  tabs: ReadonlyArray<{ tabId: string }>,
  heldNameKeys: ReadonlySet<string>,
  now: number,
): Promise<{ ok: true; documents: AdmittedShareDocument[] } | ShareRefusal> {
  const panels = readPanels(sessionKey, now).state;
  const candidates: Array<{ workspaceId: string; path: string }> = [];
  for (const tab of tabs) {
    const source = fileTabSource(panels, tab.tabId);
    if (!source.ok) {
      return source;
    }
    candidates.push({ workspaceId: source.workspaceId, path: source.path });
  }
  return await admitShareDocuments(candidates, { agentId, sessionKey }, heldNameKeys);
}

export type CreateOwnedShareInput = {
  sessionKey: string;
  name?: string;
  documents: ReadonlyArray<{ tabId: string }>;
  expiresInDays?: number | null;
  by: "operator" | "agent";
  now: number;
};

/** A new `files` share bound to the chat it was made in, owned here, with any number of documents from none up. */
export async function createOwnedShare(
  input: CreateOwnedShareInput,
): Promise<{ ok: true; share: ShareRecord } | ShareRefusal> {
  // The members' reader of the name, applied before the row holds it (W-3):
  // a name they would refuse would make them refuse every roster after it.
  const named = input.name?.trim() ? readShareName(input.name) : undefined;
  if (named === null) {
    return refuse("invalid_settings", SHARE_NAME_RULE);
  }
  const agent = resolveShareAgent(parseAgentSessionKey(input.sessionKey)?.agentId);
  if (!agent.ok) {
    return agent;
  }
  // A share may start with no documents (Frank, 2026-11-15: "i should be able to
  // start a share even if there are no files yet"): the other agents join and
  // work in the chat, and documents are added later.
  if (input.documents.length > SHARE_MAX_DOCUMENTS) {
    return refuse("document_cap", `A share holds at most ${SHARE_MAX_DOCUMENTS} documents.`);
  }
  const admitted =
    input.documents.length === 0
      ? { ok: true as const, documents: [] as AdmittedShareDocument[] }
      : await admitTabs(input.sessionKey, agent.agentId, input.documents, new Set(), input.now);
  if (!admitted.ok) {
    return admitted;
  }
  const identity = loadA2aInstanceIdentity();
  const origin = resolveA2aExpectedOrigin();
  if (!identity.ok || !origin) {
    return refuse("no_public_address", "This instance has no public address or identity another instance can reach.");
  }
  const shareId = randomUUID();
  const ownerParticipantId = randomUUID();
  const linkDigest = mintShareLinkDigest(shareId, 0);
  if (!linkDigest) {
    return refuse("link_unavailable", "The link secret cannot be read on this instance.");
  }
  // Never the chat's title: it says what the conversation is about, and the
  // conversation is never sent (the security review of the read-only copy).
  const name = named ?? readShareName(admitted.documents[0]?.filename) ?? "Working together";
  await runShareTransaction((database) => {
    insertShareRowInTransaction(database, {
      localId: shareId,
      shareId,
      kind: "files",
      role: "owner",
      state: "active",
      name,
      localSessionKey: input.sessionKey,
      askedFromSessionKey: null,
      agentId: agent.agentId,
      linkDigest,
      expiresAt: expiryFromDays(
        input.expiresInDays === undefined ? SHARE_DEFAULT_EXPIRY_DAYS : input.expiresInDays,
        input.now,
      ),
      selfParticipantId: ownerParticipantId,
      ownerParticipantId,
      ownerKeyId: identity.identity.keyId,
      ownerPublicKey: identity.identity.publicKey,
      ownerAddress: origin,
      claimedSender: null,
      requestId: null,
      now: input.now,
    });
    insertRosterRowInTransaction(database, shareId, {
      participantId: ownerParticipantId,
      keyId: identity.identity.keyId,
      publicKey: identity.identity.publicKey,
      address: origin,
      profile: shareSelfProfile(),
      agent: { name: shareAgentName(agent.agentId) },
      isOwner: true,
      isSelf: true,
      joinedAt: input.now,
    });
    for (const doc of admitted.documents) {
      insertShareDocumentInTransaction(
        database,
        shareId,
        {
          filename: doc.filename,
          state: "on",
          workspaceId: doc.workspaceId,
          path: doc.path,
          addedByParticipantId: ownerParticipantId,
        },
        input.now,
      );
    }
    bumpRosterNumberInTransaction(database, shareId, input.now);
  });
  const share = await publishShareRoster(shareId, input.now);
  if (!share) {
    return refuse("share_not_found", "The share could not be recorded.");
  }
  await appendShareNotice({
    sessionKey: input.sessionKey,
    event: "share-created",
    shareId,
    shareName: name,
    by: input.by,
    documents: admitted.documents,
    idempotencyKey: `share-notice:${shareId}:created`,
    now: input.now,
  });
  emitSharesChanged({ shareId, sessionKey: input.sessionKey });
  return { ok: true, share };
}

/** More of this chat's file tabs into a share it owns. */
export async function addOwnedShareDocuments(
  share: ShareRecord,
  tabs: ReadonlyArray<{ tabId: string }>,
  by: "operator" | "agent",
  now: number,
): Promise<{ ok: true; share: ShareRecord } | ShareRefusal> {
  if (share.role !== "owner" || !share.localSessionKey || !share.ownerParticipantId) {
    return refuse("not_owner", "Only the share's owner adds documents.");
  }
  const held = listShareDocuments(share.localId);
  if (held.length + tabs.length > SHARE_MAX_DOCUMENTS) {
    return refuse("document_cap", `A share holds at most ${SHARE_MAX_DOCUMENTS} documents.`);
  }
  const admitted = await admitTabs(
    share.localSessionKey,
    share.agentId,
    tabs,
    new Set(held.map((doc) => doc.nameKey)),
    now,
  );
  if (!admitted.ok) {
    return admitted;
  }
  const ownerParticipantId = share.ownerParticipantId;
  await runShareTransaction((database) => {
    for (const doc of admitted.documents) {
      insertShareDocumentInTransaction(
        database,
        share.localId,
        {
          filename: doc.filename,
          state: "on",
          workspaceId: doc.workspaceId,
          path: doc.path,
          addedByParticipantId: ownerParticipantId,
        },
        now,
      );
    }
    bumpRosterNumberInTransaction(database, share.localId, now);
  });
  const updated = (await publishShareRoster(share.localId, now)) ?? share;
  startShareDeliveries(share.localId, now);
  await appendShareNotice({
    sessionKey: share.localSessionKey,
    event: "document-added",
    shareId: share.shareId,
    shareName: share.name,
    by,
    documents: admitted.documents,
    idempotencyKey: `share-notice:${share.shareId}:${updated.rosterNumber}:added`,
    now,
  });
  emitSharesChanged({ shareId: share.shareId, sessionKey: share.localSessionKey });
  return { ok: true, share: updated };
}
