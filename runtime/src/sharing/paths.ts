/**
 * Where shared things live on this instance, and the one filename rule.
 *
 * Every folder a share writes into is named by THIS side's digest over the
 * owner's key and an id, never by a string a peer chose (finding 4, review
 * group 2), so two shares or two members can only share a folder by a SHA-256
 * collision. A document's key in a share is its filename (D4 as amended), and
 * `readShareFilename` is the one rule every reader of a filename applies: the
 * roster, a send's announcement, the dialog and the tool (finding 26).
 *
 * A leaf: `node:crypto`, the protected-name leaf and the vocabulary only.
 */

import { createHash } from "node:crypto";
import { A2A_TRANSFER_INBOX_FOLDER } from "../a2a/files/transfer-inbox-folder.js";
import {
  AGENT_PROTECTED_PATHS,
  STRUCTURAL_PROTECTED_PATHS,
  namesSecretBearingFile,
} from "../workspaces/protected-names.js";
import { SHARE_FILENAME_MAX_BYTES, SHARE_PEER_ID_PREFIX } from "./types.js";

/** The workspace folder every share's copies live under. */
export const SHARE_FOLDER = "shared";
/** Under a share's folder: where members' sends land, never served (finding 17). */
export const SHARE_INCOMING_FOLDER = "incoming";

const TAG_HEX_CHARS = 16;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A share id, participant id, request id or send id: a lowercase uuid. */
export function isShareUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function digestTag(label: string, parts: readonly string[]): string {
  const hash = createHash("sha256");
  hash.update(`player-one.sharing.${label}`);
  for (const part of parts) {
    hash.update("\0");
    hash.update(part);
  }
  return hash.digest("hex").slice(0, TAG_HEX_CHARS);
}

/** A share's folder name: 16 hex over the owner key id and the share id. */
export function shareTag(ownerKeyId: string, shareId: string): string {
  return digestTag("share", [ownerKeyId, shareId]);
}

/** A member's incoming folder name within one share. */
export function memberTag(ownerKeyId: string, shareId: string, participantId: string): string {
  return digestTag("member", [ownerKeyId, shareId, participantId]);
}

/** One send's incoming folder name, from its sender and send id. */
export function sendTag(ownerKeyId: string, shareId: string, senderParticipantId: string, sendId: string): string {
  return digestTag("send", [ownerKeyId, shareId, senderParticipantId, sendId]);
}

export type ShareFilenameRefusal =
  | "not_text"
  | "empty"
  | "separator"
  | "dot_name"
  | "leading_dot"
  | "surrounding_space"
  | "control_character"
  | "not_nfc"
  | "too_long"
  | "secret_name"
  | "protected_name"
  | "reserved_name";

export type ShareFilenameReading =
  | { ok: true; filename: string; nameKey: string }
  | { ok: false; reason: ShareFilenameRefusal };

// Control (Cc), format (Cf: zero-width and the bidi overrides and isolates),
// line and paragraph separators, and the private-use and unassigned planes
// that render as nothing in a list.
const FORBIDDEN_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}]/u;

const PROTECTED_NAME_KEYS: ReadonlySet<string> = new Set(
  [...STRUCTURAL_PROTECTED_PATHS, ...AGENT_PROTECTED_PATHS].map((name) => name.toLowerCase()),
);

/** The folded form two filenames are compared by: NFC, then lower case (D4). */
export function shareNameKey(filename: string): string {
  return filename.normalize("NFC").toLowerCase().normalize("NFC");
}

/** The share folder's own entry, which no document may be named (in any case). */
const RESERVED_NAME_KEY = shareNameKey(SHARE_INCOMING_FOLDER);

/**
 * Read a filename under the one rule: a basename only (no separator, not `.`
 * or `..`), already NFC, no control, format or bidi characters, no leading dot
 * and no surrounding space, at most 256 UTF-8 bytes, not a secret-bearing or
 * protected instruction name, and not the share folder's `incoming`.
 */
export function readShareFilename(raw: unknown): ShareFilenameReading {
  if (typeof raw !== "string") {
    return { ok: false, reason: "not_text" };
  }
  if (raw.length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (raw.includes("/") || raw.includes("\\")) {
    return { ok: false, reason: "separator" };
  }
  if (raw === "." || raw === "..") {
    return { ok: false, reason: "dot_name" };
  }
  if (FORBIDDEN_CHARACTER.test(raw)) {
    return { ok: false, reason: "control_character" };
  }
  if (raw.startsWith(".")) {
    return { ok: false, reason: "leading_dot" };
  }
  if (raw.trim() !== raw) {
    return { ok: false, reason: "surrounding_space" };
  }
  if (raw.normalize("NFC") !== raw) {
    return { ok: false, reason: "not_nfc" };
  }
  if (Buffer.byteLength(raw, "utf8") > SHARE_FILENAME_MAX_BYTES) {
    return { ok: false, reason: "too_long" };
  }
  if (namesSecretBearingFile(raw)) {
    return { ok: false, reason: "secret_name" };
  }
  const nameKey = shareNameKey(raw);
  if (PROTECTED_NAME_KEYS.has(nameKey)) {
    return { ok: false, reason: "protected_name" };
  }
  // A copy lives at `shared/<tag>/<filename>` beside the share's incoming
  // folder, so a document by that name, in any case, would be that folder on a
  // case-insensitive volume and on every member that holds a copy.
  if (nameKey === RESERVED_NAME_KEY) {
    return { ok: false, reason: "reserved_name" };
  }
  return { ok: true, filename: raw, nameKey };
}

function requireShareFilename(filename: string): string {
  const reading = readShareFilename(filename);
  if (!reading.ok) {
    throw new Error(`share filename refused: ${reading.reason}`);
  }
  return reading.filename;
}

/** A share's folder in the share chat's agent workspace: `shared/<shareTag>`. */
export function shareFolderPath(ownerKeyId: string, shareId: string): string {
  return `${SHARE_FOLDER}/${shareTag(ownerKeyId, shareId)}`;
}

/**
 * A copy this instance did not add itself: `shared/<shareTag>/<filename>`.
 * Throws on a filename the rule refuses: every caller has read it already, so
 * a bad one here is a broken invariant, not input.
 */
export function shareCopyPath(ownerKeyId: string, shareId: string, filename: string): string {
  return `${shareFolderPath(ownerKeyId, shareId)}/${requireShareFilename(filename)}`;
}

/** Where one member's one send lands: `shared/<shareTag>/incoming/<memberTag>/<sendTag>`. */
export function shareIncomingFolder(
  ownerKeyId: string,
  shareId: string,
  participantId: string,
  sendId: string,
): string {
  return [
    shareFolderPath(ownerKeyId, shareId),
    SHARE_INCOMING_FOLDER,
    memberTag(ownerKeyId, shareId, participantId),
    sendTag(ownerKeyId, shareId, participantId, sendId),
  ].join("/");
}

/** A roster member's peer id: `share:<shareId>:<participantId>` (D2). */
export function sharePeerId(shareId: string, participantId: string): string {
  return `${SHARE_PEER_ID_PREFIX}${shareId}:${participantId}`;
}

/** The two ids of a share peer id, or null when it is not one. */
export function parseSharePeerId(peerId: unknown): { shareId: string; participantId: string } | null {
  if (typeof peerId !== "string" || !peerId.startsWith(SHARE_PEER_ID_PREFIX)) {
    return null;
  }
  const [shareId, participantId, ...rest] = peerId.slice(SHARE_PEER_ID_PREFIX.length).split(":");
  if (rest.length > 0 || !isShareUuid(shareId) || !isShareUuid(participantId)) {
    return null;
  }
  return { shareId, participantId };
}

export function isSharePeerId(peerId: unknown): boolean {
  return parseSharePeerId(peerId) !== null;
}

/**
 * A workspace-relative path inside content that crossed from another
 * instance: a share's incoming tree (`shared/<tag>/incoming/**`) or the A2A
 * transfer inbox (`inbox/**`). Never shared on, and never served by hosting
 * (finding 17).
 */
export function isCrossedContentPath(relativePath: string): boolean {
  const segments = relativePath.split(/[\\/]+/).filter((segment) => segment.length > 0 && segment !== ".");
  if (segments[0] === A2A_TRANSFER_INBOX_FOLDER) {
    return true;
  }
  return segments[0] === SHARE_FOLDER && segments[2] === SHARE_INCOMING_FOLDER;
}
