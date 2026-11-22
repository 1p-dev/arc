/**
 * An agent's picture, on its contact card (operator ruling, 2026-10-27: "i
 * want pictures and emoji on the cards OBVIOUSLY").
 *
 * THE ONE WRITER. Every path that gives one of this installation's agents a
 * picture comes here: the `avatar_set` tool, the Agent page's upload
 * (`agent.avatar.upload`), Forge packs, `agent_create`, `agents.create` and
 * `agents.update`, `site_admin`'s `identity.avatar`, and core-agent
 * provisioning's built-in assets. The operator's own upload on the Contacts
 * page (`contact-avatar.ts`) writes the same key the same way. An imported
 * agent's picture is its peer's (`a2a/profile/imported-agent-picture.ts`).
 *
 * ALWAYS RE-ENCODED, through the contact picture pipeline
 * (`a2a/profile/picture-encode.ts`: sniff, decode, full-size WebP bound at
 * `AGENT_PICTURE_MAX_EDGE`). A size or header check cannot catch a polyglot or
 * a decompression bomb, an agent can write any file into its own workspace,
 * and the bytes are served from this instance's own origin, so nothing is kept
 * as it arrived. The card records how it was encoded (`AGENT_PICTURE_ENCODING`)
 * beside the digest of what it was made from, so a core agent's picture made
 * the old way (250 px, palette PNG) is made again on the next boot.
 *
 * WHAT GOES OUTSIDE IS SMALLER. The Agents page draws the kept file; a peer and
 * another service such as Slack are answered with the 250 px PNG derivative
 * (`a2a/profile/avatar-route.ts`, `a2a/http/share-route.ts`).
 *
 * ONE FILE PER CARD, under the card's own key (`contactAvatarKey`), and the
 * card's `avatarRef` names it with its mtime (`?v=`), so a new picture is a new
 * URL. `avatarSource` says who chose it, and a picture the operator chose is
 * never replaced by the platform's (`unlessOperator`).
 */

import {
  a2aSharedAvatarPath,
  type A2aSharedAvatarType,
  writeA2aSharedAvatar,
  writeA2aSharedAvatarSync,
} from "../../a2a/profile/avatar-store.js";
import { encodeA2aSharedPicture } from "../../a2a/profile/picture-encode.js";
import { AGENT_PICTURE_ENCODING, AGENT_PICTURE_MAX_EDGE } from "../../agents/avatar-sizes.js";
import {
  agentCardPictureDigestOf,
  agentCardPictureEncodingOf,
  agentPictureDigest,
  readAgentCardName,
} from "./agent-card-names.js";
import { ensureAgentCard, unnamedAgentCardName } from "./agent-card.js";
import { contactAvatarKey } from "./contact-avatar-key.js";
import { getContact, remakeAgentCardAvatarRef, setAgentCardAvatarRef } from "./contacts.js";
import type { Contact, ContactAvatarSource } from "./types.js";

export type AgentCardPictureResult =
  | { ok: true; contact: Contact; avatarRef: string }
  | {
      ok: false;
      error: "not_an_image" | "store_failed" | "kept_operator" | "not_found";
      message: string;
    };

/** The agent's card, made first (with the name it already shows as) when it has none. */
function cardFor(agentId: string): Contact {
  const held = readAgentCardName(agentId);
  const card = held ? getContact(held.contactId) : null;
  return card ?? ensureAgentCard({ agentId, name: unnamedAgentCardName(agentId) });
}

const KEPT_OPERATOR = {
  ok: false,
  error: "kept_operator",
  message: "The operator chose this agent's picture; it is kept.",
} as const;

/**
 * Put `bytes` on the agent's card as its picture, re-encoded. `digest` names
 * what it was made from when that is not `bytes` itself (a spare-pool face
 * normalised before it got here); it defaults to their digest.
 */
export async function setAgentCardPicture(params: {
  agentId: string;
  bytes: Buffer;
  source: Exclude<ContactAvatarSource, "peer">;
  digest?: string;
  unlessOperator?: boolean;
}): Promise<AgentCardPictureResult> {
  const card = cardFor(params.agentId);
  if (params.unlessOperator && card.avatarSource === "operator") {
    return KEPT_OPERATOR;
  }
  const encoded = await encodeA2aSharedPicture(params.bytes, AGENT_PICTURE_MAX_EDGE);
  if (!encoded.ok) {
    return {
      ok: false,
      error: "not_an_image",
      message:
        encoded.reason === "not_an_image"
          ? "The picture must be a PNG, JPEG or WebP image."
          : "The picture could not be read as an image.",
    };
  }
  const key = contactAvatarKey(card.id);
  const stored = await writeA2aSharedAvatar({ key, bytes: encoded.picture.bytes, type: encoded.picture.type });
  if (!stored) {
    return { ok: false, error: "store_failed", message: "The picture could not be stored." };
  }
  const avatarRef = a2aSharedAvatarPath(key, stored.modifiedMs);
  const contact = setAgentCardAvatarRef(card.id, {
    avatarRef,
    source: params.source,
    pictureDigest: params.digest ?? agentPictureDigest(params.bytes),
    pictureEncoding: AGENT_PICTURE_ENCODING,
    unlessOperator: params.unlessOperator,
  });
  if (!contact) {
    return params.unlessOperator
      ? KEPT_OPERATOR
      : { ok: false, error: "not_found", message: `Agent '${params.agentId}' has no contact card.` };
  }
  return { ok: true, contact, avatarRef };
}

/**
 * File a picture that has ALREADY been through `encodeA2aSharedPicture`, for
 * a caller that cannot await: the one-time migration's `run`, which the runner
 * holds inside a synchronous transaction. True when the card now has it.
 */
export function fileEncodedAgentCardPictureSync(params: {
  contactId: string;
  picture: { bytes: Buffer; type: A2aSharedAvatarType };
  source: ContactAvatarSource;
  digest?: string;
  version?: string | null;
}): boolean {
  const key = contactAvatarKey(params.contactId);
  const stored = writeA2aSharedAvatarSync({ key, ...params.picture, version: params.version ?? null });
  if (!stored) {
    return false;
  }
  return (
    setAgentCardAvatarRef(params.contactId, {
      avatarRef: a2aSharedAvatarPath(key, stored.modifiedMs),
      source: params.source,
      ...(params.digest ? { pictureDigest: params.digest } : {}),
      pictureEncoding: AGENT_PICTURE_ENCODING,
      unlessOperator: true,
    }) !== null
  );
}

/**
 * The same picture, made again at the current encoding
 * (`migrations/2026-11-21-agent-pictures-full-size.ts`), for a caller that
 * cannot await: the picture has ALREADY been through `encodeA2aSharedPicture`.
 * Unlike `fileEncodedAgentCardPictureSync` it files nobody's choice: whoever
 * chose the card's picture (`source`, the operator included) still did, and it
 * is refused unless the card is still filed under that source. True when the
 * card now has it.
 */
export function remakeEncodedAgentCardPictureSync(params: {
  contactId: string;
  picture: { bytes: Buffer; type: A2aSharedAvatarType };
  source: ContactAvatarSource;
}): boolean {
  const key = contactAvatarKey(params.contactId);
  const stored = writeA2aSharedAvatarSync({ key, ...params.picture, version: null });
  if (!stored) {
    return false;
  }
  return (
    remakeAgentCardAvatarRef(params.contactId, {
      avatarRef: a2aSharedAvatarPath(key, stored.modifiedMs),
      source: params.source,
      pictureEncoding: AGENT_PICTURE_ENCODING,
    }) !== null
  );
}

export type BuiltinAgentPictureOutcome = "unchanged" | "kept_operator" | "set" | "refused";

/**
 * A core agent's picture follows its shipped asset (`agents/registry/provision.ts`):
 * replaced when the asset's digest is not the one the card records, or when the
 * card records an older encoding than the current one (`AGENT_PICTURE_ENCODING`:
 * the 250 px palette PNG), and never over a picture the operator chose. An
 * unchanged asset made the current way costs one hash and one card read, and no
 * re-encode. `digest` names what the picture was made from when that is not
 * `asset` itself (a seeded harness agent's, drawn from its harness's mark and
 * tint: `agents/agent-harness/picture.ts`).
 */
export async function syncBuiltinAgentCardPicture(params: {
  agentId: string;
  asset: Buffer;
  digest?: string;
}): Promise<BuiltinAgentPictureOutcome> {
  const card = cardFor(params.agentId);
  const digest = params.digest ?? agentPictureDigest(params.asset);
  if (
    agentCardPictureDigestOf(card.metadata) === digest &&
    agentCardPictureEncodingOf(card.metadata) >= AGENT_PICTURE_ENCODING
  ) {
    return "unchanged";
  }
  if (card.avatarSource === "operator") {
    return "kept_operator";
  }
  const result = await setAgentCardPicture({
    agentId: params.agentId,
    bytes: params.asset,
    source: "platform",
    digest,
    unlessOperator: true,
  });
  if (result.ok) {
    return "set";
  }
  return result.error === "kept_operator" ? "kept_operator" : "refused";
}
