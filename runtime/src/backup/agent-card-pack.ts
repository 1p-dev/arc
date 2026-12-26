// An agent's contact card travels in its pack (operator ruling, 2026-10-27:
// card pictures travel with backups and agent packs). Since the agent cards
// rounds, an agent's name, emoji and picture live on its card and nowhere
// else that is read, so a pack without the card moved an agent without them.
//
// OUT: `agents/<id>/card.json` (`PackedAgentCard`: the name, the emoji, who
// chose the picture) and, beside it, `card-picture<ext>`: the stored file
// itself, already re-encoded when it was filed.
//
// IN, through the card's own writers (`agent-card.ts`, `agent-card-picture.ts`),
// which re-encode the picture, because a pack is untrusted input. What the pack
// carries replaces what the card holds; what it does not carry is left as it
// is, as the agent's workspace files are merged. A pack an older build wrote
// has no card: the name and emoji its registration carried are used (`name`,
// else `identity.name`; `identity.emoji`), and the picture its workspace
// carried (`identity.avatar`, else `avatar.webp`), read from the pack itself.
//
// When a full restore brings the Main contact list, the card is the list's: it
// travels there whole, with its picture (`contact-list-pictures.ts`), and the
// list's applier replaces the list's contacts. An import into an instance in
// use writes the card here even then: the list may be from before agents had
// cards, and its applier replaces this card only with one of its own
// (`contact-list-kept-agent-cards.ts`).

import { join, relative, resolve } from "node:path";
import { removeA2aSharedAvatar } from "../a2a/profile/avatar-store.js";
import { importedAgentPictureSlot, storeImportedAgentPicture } from "../a2a/profile/imported-agent-picture.js";
import { encodeA2aSharedPicture } from "../a2a/profile/picture-encode.js";
import { isImportedAgentEntry } from "../agents/agent-name.js";
import { readAgentPictureParam } from "../agents/agent-picture-param.js";
import { isWithin } from "../canon/paths.js";
import { readAgentCardEmoji } from "../flowdown/runtime/agent-card-emoji.js";
import { agentCardNameFromText, readAgentCardName } from "../flowdown/runtime/agent-card-names.js";
import { setAgentCardPicture } from "../flowdown/runtime/agent-card-picture.js";
import {
  ensureAgentCard,
  renameAgentCard,
  setAgentCardEmoji,
  unnamedAgentCardName,
} from "../flowdown/runtime/agent-card.js";
import { contactAvatarKey } from "../flowdown/runtime/contact-avatar-key.js";
import { getContact } from "../flowdown/runtime/contacts.js";
import { MAIN_CONTACT_LIST_ID, type ContactAvatarSource } from "../flowdown/runtime/types.js";
import { readSafeExistingFileBytesAsync } from "../knowledge/memory-space-safe-read.js";
import { getTaggedLogger } from "../logging/tagged-log.js";
import { isRecord } from "../utils.js";
import type { ApplyContext } from "./apply-types.js";
import { appendStoredPicture, readStagedPicture, rememberStoredPictureForUndo } from "./stored-pictures.js";
import type { ZipPartWriter } from "./zip-stream.js";

/** The card, beside the registration in an agent's pack folder. */
export const AGENT_CARD_FILE = "card.json";
/** Its picture, with the stored file's extension. */
export const AGENT_CARD_PICTURE = "card-picture";

/** What `card.json` holds. */
export type PackedAgentCard = {
  name: string;
  emoji?: string;
  /** Who chose the picture beside it, when there is one. */
  pictureSource?: ContactAvatarSource;
};

/** More than any card needs; a larger `card.json` is not one this build wrote. */
const CARD_FILE_MAX_BYTES = 64 * 1024;

/**
 * Write the agent's card into its pack folder `base` (`agents/<id>`). The
 * card's name, for the manifest; undefined for an agent with no card.
 */
export async function packAgentCard(agentId: string, base: string, writer: ZipPartWriter): Promise<string | undefined> {
  const held = readAgentCardName(agentId);
  if (!held) {
    return undefined;
  }
  const card: PackedAgentCard = { name: held.name, ...(held.emoji ? { emoji: held.emoji } : {}) };
  // `avatarRef` is set only when it is the file under the card's own key.
  if (
    held.avatarRef &&
    (await appendStoredPicture(writer, contactAvatarKey(held.contactId), `${base}/${AGENT_CARD_PICTURE}`))
  ) {
    card.pictureSource = getContact(held.contactId)?.avatarSource ?? "peer";
  }
  await writer.append(`${base}/${AGENT_CARD_FILE}`, Buffer.from(`${JSON.stringify(card, null, 2)}\n`, "utf-8"));
  return held.name;
}

/** What a pack says the card is, read and checked. */
type CardFace = {
  format: "card" | "registration";
  name?: string;
  emoji?: string;
  picture?: { bytes: Buffer; source: "operator" | "platform" };
};

/**
 * A built-in agent's picture keeps following its shipped asset; any other the
 * operator chose, by importing it.
 */
function importedPictureSource(source: unknown): "operator" | "platform" {
  return source === "platform" ? "platform" : "operator";
}

/**
 * File a packed picture on the agent's card, re-encoded: a pack is untrusted.
 * An imported A2A agent's face is its peer's, filed as the peer's so the next
 * exchange or card refresh can replace it; only a local agent's picture is the
 * operator's (or a built-in's) to keep, whatever the pack claims (review,
 * 2026-10-27).
 */
async function importCardPicture(params: {
  agentId: string;
  kind: "team" | "external";
  picture: NonNullable<CardFace["picture"]>;
}): Promise<"filed" | "refused"> {
  if (params.kind === "external") {
    const encoded = await encodeA2aSharedPicture(params.picture.bytes);
    if (!encoded.ok || !importedAgentPictureSlot(params.agentId)) {
      return "refused";
    }
    await storeImportedAgentPicture({ localAgentId: params.agentId, picture: encoded.picture });
    return "filed";
  }
  const result = await setAgentCardPicture({
    agentId: params.agentId,
    bytes: params.picture.bytes,
    source: params.picture.source,
  });
  return result.ok ? "filed" : "refused";
}

/** `card.json` as this build reads it, or undefined when the pack has none it can use. */
async function readPackedCard(stagingRoot: string, entityDir: string): Promise<CardFace | undefined> {
  let parsed: unknown;
  try {
    const bytes = await readSafeExistingFileBytesAsync(
      stagingRoot,
      join(entityDir, AGENT_CARD_FILE),
      "unsafe_backup_card",
      "unreadable_backup_card",
      CARD_FILE_MAX_BYTES,
    );
    parsed = bytes ? JSON.parse(bytes.toString("utf-8")) : undefined;
  } catch {
    return undefined;
  }
  const name = isRecord(parsed) && typeof parsed.name === "string" ? agentCardNameFromText(parsed.name) : undefined;
  if (!isRecord(parsed) || !name) {
    return undefined;
  }
  const emoji = readAgentCardEmoji(parsed.emoji);
  const bytes = await readStagedPicture(stagingRoot, relative(stagingRoot, join(entityDir, AGENT_CARD_PICTURE)));
  return {
    format: "card",
    name,
    ...(emoji ? { emoji } : {}),
    ...(bytes ? { picture: { bytes, source: importedPictureSource(parsed.pictureSource) } } : {}),
  };
}

/** What a pack an older build wrote says, from its registration and its workspace. */
async function readRegistrationFace(entityDir: string, registration: Record<string, unknown>): Promise<CardFace> {
  const identity = isRecord(registration.identity) ? registration.identity : {};
  const name =
    agentCardNameFromText(typeof registration.name === "string" ? registration.name : undefined) ??
    agentCardNameFromText(typeof identity.name === "string" ? identity.name : undefined);
  const emoji = readAgentCardEmoji(identity.emoji);
  const named = typeof identity.avatar === "string" && identity.avatar.trim() ? identity.avatar : "avatar.webp";
  // The pack's own copy of the workspace, never the target's.
  const read = await readAgentPictureParam(named, join(entityDir, "workspace"));
  return {
    format: "registration",
    ...(name ? { name } : {}),
    ...(emoji ? { emoji } : {}),
    ...(read.ok ? { picture: { bytes: read.bytes, source: "operator" as const } } : {}),
  };
}

/**
 * Give the agent `targetId` the card its pack carried (`sourceId`'s folder in
 * the staging dir). `registration` is the pack's registration entry.
 */
export async function applyAgentCardFromPack(
  ctx: ApplyContext,
  params: { sourceId: string; targetId: string; registration: Record<string, unknown> },
): Promise<void> {
  if (ctx.hold && ctx.applying?.has(`contactList:${MAIN_CONTACT_LIST_ID}`)) {
    return;
  }
  const stagingRoot = resolve(ctx.stagingDir);
  const entityDir = resolve(stagingRoot, "agents", params.sourceId);
  if (!isWithin(stagingRoot, entityDir)) {
    // An id the manifest names that leaves the staging dir: nothing of it is read.
    return;
  }
  const face =
    (await readPackedCard(stagingRoot, entityDir)) ?? (await readRegistrationFace(entityDir, params.registration));
  const runtime = isRecord(params.registration.runtime) ? params.registration.runtime : null;
  // External when either the registration or the card already here says so:
  // an imported agent's face stays its peer's.
  const held = readAgentCardName(params.targetId);
  const heldKind = held ? getContact(held.contactId)?.kind : undefined;
  const kind = isImportedAgentEntry({ runtime }) || heldKind === "external" ? "external" : "team";
  const card = face.name
    ? renameAgentCard({
        agentId: params.targetId,
        name: face.name,
        kind,
        withinCallerTransaction: ctx.inTransaction === true,
      })
    : ensureAgentCard({
        agentId: params.targetId,
        name: unnamedAgentCardName(params.targetId),
        kind,
        withinCallerTransaction: ctx.inTransaction === true,
      });
  if (face.emoji) {
    setAgentCardEmoji({ agentId: params.targetId, emoji: face.emoji });
  }
  let picture: "none" | "filed" | "refused" = "none";
  if (face.picture) {
    const pictureKey = contactAvatarKey(card.id);
    await rememberStoredPictureForUndo(ctx, pictureKey);
    picture = await importCardPicture({ agentId: params.targetId, kind, picture: face.picture });
    // The Main list's own card may take this one's place later in the import:
    // the picture filed for a card that is gone goes too.
    ctx.fsCleanup?.push(async () => {
      if (!getContact(card.id)) {
        await removeA2aSharedAvatar(pictureKey);
      }
    });
  }
  const fields = { evt: "agent-card-imported", agent: params.targetId, format: face.format, picture };
  if (picture === "refused") {
    getTaggedLogger("backup-import").warn(fields, "agent card imported; its picture is not an image a card keeps");
  } else {
    getTaggedLogger("backup-import").info(fields, "agent card imported");
  }
}
