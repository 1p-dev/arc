/**
 * A member's send announcement, read once where it enters (private-repo/1p/shared-
 * documents D2, D16, D17; lanes/files-and-wake.md "Data and wire shapes";
 * findings 10 and 26).
 *
 * Core's member route has proved the signer and checked `{ v, kind, rosterNumber }`
 * (A5); this reads the rest. Every field is whitelisted and unknown ones are
 * dropped; the filename passes the one filename rule (`paths.ts`); the offer
 * passes the transfer component's own check and must name exactly one file of
 * exactly the announced size; the note is capped; the details pass
 * `parseSendDetails`. Nothing here is trusted beyond its shape: whether the
 * document is known, On, or the sender's to add is the arrival's to decide.
 */

import { parseOffer, type TransferOffer } from "../../instance-transfer/index.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import { SHARE_INCOMING_FOLDER, isShareUuid, readShareFilename } from "../paths.js";
import { parseSendDetails, type ShareSendDetails } from "../send-details.js";
import { SHARE_DOCUMENT_MAX_BYTES, SHARE_NOTE_MAX_BYTES, SHARE_WIRE_VERSION, type ShareWireRefusal } from "../types.js";

export const SHARE_SEND_REASONS = ["send", "fetch", "join"] as const;
export type ShareSendReason = (typeof SHARE_SEND_REASONS)[number];

export type ShareSendAnnouncement = {
  v: 1;
  kind: "send";
  sendId: string;
  filename: string;
  /** The sender adds this document to the share with this send (L8). */
  newDocument: boolean;
  sha256: string;
  builtOnSha256: string | null;
  size: number;
  mediaType?: string;
  note: string;
  details: ShareSendDetails;
  reason: ShareSendReason;
  offer: TransferOffer;
  chain: { id: string; hop: number };
  sentAt: number;
};

const SHA256 = /^[a-f0-9]{64}$/;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i;
const CHAIN_ID = /^[A-Za-z0-9:_-]{1,128}$/;

function safeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** What a refused body declared, read only far enough to name it to the receiving agent. */
export type DeclaredShareSend = Pick<
  ShareSendAnnouncement,
  "sendId" | "filename" | "size" | "sha256" | "builtOnSha256"
>;

export type AnnouncementReading =
  | { ok: true; value: ShareSendAnnouncement }
  | { ok: false; reason: ShareWireRefusal; declared?: DeclaredShareSend };

const BAD_BODY: AnnouncementReading = { ok: false, reason: "bad_body" };

/** Read the body of a signed `announce { kind: "send" }`. */
export function parseShareSendAnnouncement(
  raw: unknown,
  options: { allowLoopbackHttp?: boolean } = {},
): AnnouncementReading {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return BAD_BODY;
  }
  const body = raw as Record<string, unknown>;
  if (body.v !== SHARE_WIRE_VERSION || body.kind !== "send" || !isShareUuid(body.sendId)) {
    return BAD_BODY;
  }
  const filename = readShareFilename(body.filename);
  // A document named `incoming` would be the share's incoming folder on every member that holds a copy.
  if (!filename.ok || filename.nameKey === SHARE_INCOMING_FOLDER) {
    return { ok: false, reason: "unsafe_path" };
  }
  if (!safeCount(body.size)) {
    return BAD_BODY;
  }
  if (typeof body.sha256 !== "string" || !SHA256.test(body.sha256)) {
    return BAD_BODY;
  }
  const builtOn = body.builtOnSha256;
  if (builtOn !== null && (typeof builtOn !== "string" || !SHA256.test(builtOn))) {
    return BAD_BODY;
  }
  if (body.size > SHARE_DOCUMENT_MAX_BYTES) {
    // The receiving agent is told the file was too big (group 3 ruling), so
    // the refusal carries what the body declared, each field already read.
    return {
      ok: false,
      reason: "too_large",
      declared: {
        sendId: body.sendId,
        filename: filename.filename,
        size: body.size,
        sha256: body.sha256,
        builtOnSha256: builtOn,
      },
    };
  }
  if (typeof body.newDocument !== "boolean" || typeof body.note !== "string") {
    return BAD_BODY;
  }
  if (Buffer.byteLength(body.note, "utf8") > SHARE_NOTE_MAX_BYTES) {
    return BAD_BODY;
  }
  if (typeof body.reason !== "string" || !(SHARE_SEND_REASONS as readonly string[]).includes(body.reason)) {
    return BAD_BODY;
  }
  const chain = body.chain as Record<string, unknown> | undefined;
  if (
    !chain ||
    typeof chain !== "object" ||
    typeof chain.id !== "string" ||
    !CHAIN_ID.test(chain.id) ||
    !safeCount(chain.hop)
  ) {
    return BAD_BODY;
  }
  if (chain.hop > TEAM_CHAT_MAX_CAUSAL_HOPS) {
    return { ok: false, reason: "hop_limit" };
  }
  if (!safeCount(body.sentAt)) {
    return BAD_BODY;
  }
  const details = parseSendDetails(body.details);
  if (!details) {
    return { ok: false, reason: "invalid_details" };
  }
  const offer = parseOffer(body.offer, options.allowLoopbackHttp ?? false);
  if (!offer || offer.fileCount !== 1 || offer.totalBytes !== body.size) {
    return { ok: false, reason: "invalid_offer" };
  }
  const mediaType = typeof body.mediaType === "string" && MEDIA_TYPE.test(body.mediaType) ? body.mediaType : undefined;
  return {
    ok: true,
    value: {
      v: 1,
      kind: "send",
      sendId: body.sendId,
      filename: filename.filename,
      newDocument: body.newDocument,
      sha256: body.sha256,
      builtOnSha256: builtOn,
      size: body.size,
      ...(mediaType ? { mediaType } : {}),
      note: body.note,
      details,
      reason: body.reason as ShareSendReason,
      offer,
      chain: { id: chain.id, hop: chain.hop },
      sentAt: body.sentAt,
    },
  };
}
