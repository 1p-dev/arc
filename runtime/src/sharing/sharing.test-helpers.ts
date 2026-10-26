/**
 * Fixtures the sharing tests share: the hostile filename list and new rows in
 * the shapes the service mints. Rows only; each test owns its environment
 * (`createA2aTestEnvironment`).
 */

import crypto from "node:crypto";
import type { NewRosterRow } from "./store-roster.js";
import type { NewShareRow } from "./store.js";

/** The hostile filename list (lanes/core.md "A filename is a plain name", finding 26). */
export const HOSTILE_SHARE_FILENAMES: ReadonlyArray<[string, string]> = [
  ["a parent traversal", "../../ROLE.md"],
  ["a forward slash", "a/b.md"],
  ["a backslash", "a\\b.md"],
  ["a dot", "."],
  ["two dots", ".."],
  ["an environment file", ".env"],
  ["a structural instruction file", "AGENTS.md"],
  ["an agent instruction file", "ROLE.md"],
  ["an instruction file in other case", "role.md"],
  ["the memory tree", "engram"],
  ["a NUL", "a\u0000b.md"],
  ["a bidi override", "agreement‮dm.exe"],
  ["a zero-width joiner", "agree‍ment.md"],
  ["a line separator", "a b.md"],
  ["a name past 256 bytes", `${"a".repeat(254)}.md`],
  ["a decomposed (NFD) name", "Café.md"],
  ["a leading space", " agreement.md"],
  ["a trailing space", "agreement.md "],
  ["an empty name", ""],
  ["a git config", ".git"],
  ["the share folder's incoming", "incoming"],
  ["the share folder's incoming in other case", "InComing"],
];

/**
 * Share names no side may hold (security code review W-3): the peer-text rule
 * refuses each, so an owner refuses them at every entry point and a member
 * refuses a roster carrying one. A line break is not here: it folds to a space.
 */
export const HOSTILE_SHARE_NAMES: ReadonlyArray<[string, string]> = [
  ["a bidi override", "Agreement\u202Etxt.exe"],
  ["a right-to-left mark", "Agreement\u200F"],
  ["a bidi isolate", "\u2067Agreement"],
  ["a zero-width space", "Agree\u200Bment"],
  ["a byte order mark", "Agree\uFEFFment"],
  ["a NUL", "Agree\u0000ment"],
  ["a C1 control", "Agree\u0085ment"],
  ["a name past 200 characters", "a".repeat(201)],
];

export function shareUuid(): string {
  return crypto.randomUUID();
}

export function ownerShareRow(overrides: Partial<NewShareRow> = {}): NewShareRow {
  const shareId = overrides.shareId ?? shareUuid();
  return {
    localId: shareId,
    shareId,
    kind: "files",
    role: "owner",
    state: "active",
    name: "Agreement",
    localSessionKey: "agent:general:dashboard:owner-chat",
    askedFromSessionKey: null,
    agentId: "general",
    linkDigest: null,
    expiresAt: null,
    selfParticipantId: "00000000-0000-4000-8000-00000000000a",
    ownerParticipantId: "00000000-0000-4000-8000-00000000000a",
    ownerKeyId: "owner-key",
    ownerPublicKey: "owner-public-key",
    ownerAddress: "https://owner.example",
    claimedSender: null,
    requestId: null,
    now: 1_000,
    ...overrides,
  };
}

export function memberShareRow(overrides: Partial<NewShareRow> = {}): NewShareRow {
  return ownerShareRow({
    localId: shareUuid(),
    role: "member",
    state: "asked",
    name: "",
    localSessionKey: null,
    askedFromSessionKey: "agent:general:dashboard:asked-from",
    selfParticipantId: null,
    ownerParticipantId: null,
    requestId: shareUuid(),
    ...overrides,
  });
}

export function rosterRow(overrides: Partial<NewRosterRow> = {}): NewRosterRow {
  return {
    participantId: shareUuid(),
    keyId: `key-${shareUuid()}`,
    publicKey: "public-key",
    address: "https://member.example",
    profile: { displayName: "Jake", installation: "Horizon" },
    agent: { name: "Mai" },
    isOwner: false,
    isSelf: false,
    joinedAt: 1_000,
    ...overrides,
  };
}
