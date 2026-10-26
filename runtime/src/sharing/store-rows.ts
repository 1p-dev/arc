/**
 * Raw `share*` rows into typed records, failing closed.
 *
 * A row whose kind, role or state this build does not know reads as no row at
 * all (the `rowToGrant` rule in `a2a/store/rows.ts`): these rows decide who is
 * let in and where a file lands, and an unreadable authorization row must
 * never be coerced into a permissive default. Display-only JSON (a profile, an
 * agent's name) reads leniently instead, as empty text.
 */

import { optionalNumber, optionalText, type Row } from "../a2a/store/rows.js";
import {
  SHARE_DOCUMENT_STATES,
  SHARE_KINDS,
  SHARE_REQUEST_STATES,
  SHARE_ROLES,
  SHARE_STATES,
  type ShareAgentFacts,
  type ShareDocumentState,
  type ShareKind,
  type ShareProfile,
  type ShareRequestState,
  type ShareRole,
  type ShareState,
} from "./types.js";

export type ShareRecord = {
  localId: string;
  shareId: string;
  kind: ShareKind;
  role: ShareRole;
  state: ShareState;
  name: string;
  localSessionKey: string | null;
  askedFromSessionKey: string | null;
  agentId: string;
  linkDigest: string | null;
  linkGeneration: number;
  linkRotatedAt: number | null;
  expiresAt: number | null;
  selfParticipantId: string | null;
  ownerParticipantId: string | null;
  ownerKeyId: string;
  ownerPublicKey: string;
  ownerAddress: string;
  claimedSender: string | null;
  requestId: string | null;
  rosterNumber: number;
  rosterJson: string | null;
  rosterSignature: string | null;
  showPresence: boolean;
  requestBellAt: number | null;
  leaveAttempts: number;
  leaveNextAt: number | null;
  leaveSettledAt: number | null;
  rev: number;
  createdAt: number;
  updatedAt: number;
  endedAt: number | null;
};

export type ShareRosterMember = {
  shareLocalId: string;
  participantId: string;
  keyId: string;
  publicKey: string;
  address: string;
  profile: ShareProfile;
  agent: ShareAgentFacts;
  isOwner: boolean;
  isSelf: boolean;
  joinedAt: number;
  ackedRosterNumber: number;
  pushAttempts: number;
  nextPushAt: number | null;
  presenceTurn: "running" | "idle" | null;
  presenceAt: number | null;
  lastActiveAt: number | null;
  avatarKey: string | null;
};

export type ShareRequestRecord = {
  requestId: string;
  shareLocalId: string;
  linkGeneration: number;
  askerKeyId: string;
  askerPublicKey: string;
  askerAddress: string;
  clientAddress: string | null;
  profile: ShareProfile;
  agent: ShareAgentFacts;
  claimedSender: string | null;
  state: ShareRequestState;
  participantId: string | null;
  refusalAttempts: number;
  refusalSettledAt: number | null;
  createdAt: number;
  updatedAt: number;
  answeredAt: number | null;
};

export type ShareDocumentRecord = {
  shareLocalId: string;
  filename: string;
  nameKey: string;
  state: ShareDocumentState;
  workspaceId: string | null;
  path: string | null;
  addedByParticipantId: string;
  baseSha256: string | null;
  createdAt: number;
  updatedAt: number;
};

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function textOrNull(value: unknown): string | null {
  return optionalText(value) ?? null;
}

function numberOrNull(value: unknown): number | null {
  return optionalNumber(value) ?? null;
}

function readJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function readStoredProfile(value: unknown): ShareProfile {
  const raw = readJsonObject(value);
  const avatarPath = optionalText(raw.avatarPath);
  const avatarVersion = optionalText(raw.avatarVersion);
  return {
    displayName: typeof raw.displayName === "string" ? raw.displayName : "",
    installation: typeof raw.installation === "string" ? raw.installation : "",
    ...(avatarPath ? { avatarPath } : {}),
    ...(avatarVersion ? { avatarVersion } : {}),
  };
}

export function readStoredAgent(value: unknown): ShareAgentFacts {
  const raw = readJsonObject(value);
  return { name: typeof raw.name === "string" ? raw.name : "" };
}

export function rowToShare(row: Row): ShareRecord | null {
  if (!oneOf(SHARE_KINDS, row.kind) || !oneOf(SHARE_ROLES, row.role) || !oneOf(SHARE_STATES, row.state)) {
    return null;
  }
  return {
    localId: String(row.local_id),
    shareId: String(row.share_id),
    kind: row.kind,
    role: row.role,
    state: row.state,
    name: typeof row.name === "string" ? row.name : "",
    localSessionKey: textOrNull(row.local_session_key),
    askedFromSessionKey: textOrNull(row.asked_from_session_key),
    agentId: String(row.agent_id),
    linkDigest: textOrNull(row.link_digest),
    linkGeneration: Number(row.link_generation ?? 0),
    linkRotatedAt: numberOrNull(row.link_rotated_at),
    expiresAt: numberOrNull(row.expires_at),
    selfParticipantId: textOrNull(row.self_participant_id),
    ownerParticipantId: textOrNull(row.owner_participant_id),
    ownerKeyId: String(row.owner_key_id),
    ownerPublicKey: String(row.owner_public_key),
    ownerAddress: String(row.owner_address),
    claimedSender: textOrNull(row.claimed_sender),
    requestId: textOrNull(row.request_id),
    rosterNumber: Number(row.roster_number ?? 0),
    rosterJson: textOrNull(row.roster_json),
    rosterSignature: textOrNull(row.roster_signature),
    showPresence: Number(row.show_presence) === 1,
    requestBellAt: numberOrNull(row.request_bell_at),
    leaveAttempts: Number(row.leave_attempts ?? 0),
    leaveNextAt: numberOrNull(row.leave_next_at),
    leaveSettledAt: numberOrNull(row.leave_settled_at),
    rev: Number(row.rev ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    endedAt: numberOrNull(row.ended_at),
  };
}

export function rowToRosterMember(row: Row): ShareRosterMember {
  const presence = row.presence_turn;
  return {
    shareLocalId: String(row.share_local_id),
    participantId: String(row.participant_id),
    keyId: String(row.key_id),
    publicKey: String(row.public_key),
    address: String(row.address),
    profile: readStoredProfile(row.profile_json),
    agent: readStoredAgent(row.agent_json),
    isOwner: Number(row.is_owner) === 1,
    isSelf: Number(row.is_self) === 1,
    joinedAt: Number(row.joined_at),
    ackedRosterNumber: Number(row.acked_roster_number ?? 0),
    pushAttempts: Number(row.push_attempts ?? 0),
    nextPushAt: numberOrNull(row.next_push_at),
    presenceTurn: presence === "running" || presence === "idle" ? presence : null,
    presenceAt: numberOrNull(row.presence_at),
    lastActiveAt: numberOrNull(row.last_active_at),
    avatarKey: textOrNull(row.avatar_key),
  };
}

export function rowToShareRequest(row: Row): ShareRequestRecord | null {
  if (!oneOf(SHARE_REQUEST_STATES, row.state)) {
    return null;
  }
  return {
    requestId: String(row.request_id),
    shareLocalId: String(row.share_local_id),
    linkGeneration: Number(row.link_generation ?? 0),
    askerKeyId: String(row.asker_key_id),
    askerPublicKey: String(row.asker_public_key),
    askerAddress: String(row.asker_address),
    clientAddress: textOrNull(row.client_address),
    profile: readStoredProfile(row.profile_json),
    agent: readStoredAgent(row.agent_json),
    claimedSender: textOrNull(row.claimed_sender),
    state: row.state,
    participantId: textOrNull(row.participant_id),
    refusalAttempts: Number(row.refusal_attempts ?? 0),
    refusalSettledAt: numberOrNull(row.refusal_settled_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    answeredAt: numberOrNull(row.answered_at),
  };
}

export function rowToShareDocument(row: Row): ShareDocumentRecord | null {
  if (!oneOf(SHARE_DOCUMENT_STATES, row.state)) {
    return null;
  }
  return {
    shareLocalId: String(row.share_local_id),
    filename: String(row.filename),
    nameKey: String(row.name_key),
    state: row.state,
    workspaceId: textOrNull(row.workspace_id),
    path: textOrNull(row.path),
    addedByParticipantId: String(row.added_by_participant_id),
    baseSha256: textOrNull(row.base_sha256),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}
