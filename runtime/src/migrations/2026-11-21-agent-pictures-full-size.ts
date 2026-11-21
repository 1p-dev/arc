/**
 * Make the pictures this instance's agents already have as sharp as the ones a
 * new agent gets, once.
 *
 * WHY. Every agent picture was kept at 250 px as a 256-color PNG and drawn on
 * the Agents page at up to about 344 CSS pixels wide (Frank, 21 Nov 2026:
 * "agent images always seem lo-res in the agents main page"). From this build a
 * picture is kept at `AGENT_PICTURE_MAX_EDGE` as full-color WebP
 * (`agents/avatar-sizes.ts`), but the cards already on an instance still hold
 * the old file, and only the core agents follow their asset on boot
 * (`syncBuiltinAgentCardPicture`).
 *
 * WHAT IT DOES. Every agent card with a recorded digest and an encoding older
 * than the current one, whose picture the platform chose OR the operator chose,
 * is made again from the shipped file that digest names: a core or domain
 * asset, a spare-pool face, a catalogue pack's avatar
 * (`agents/bundled-picture-sources.ts`). `prepare` finds and re-encodes them;
 * `run` files them (`remakeEncodedAgentCardPictureSync`). One line says how
 * many (`evt=agent_pictures_full_size`).
 *
 * WHOSE CHOICE IT KEEPS. The picture is the same one at a new size, so whoever
 * filed it still did: the source stays, and nothing about the card but the file
 * and how it was encoded changes. That is why a spare-pool face an agent took
 * through `avatar_set` (filed as the operator's: "whoever names one here is
 * choosing it") is made again too, which a "never touch an operator's picture"
 * rule would have left at 250 px. An operator's picture is made again ONLY when
 * the card's digest names a shipped file AND the file the card keeps still looks
 * like it (`agents/picture-likeness.ts`): the digest can be stale, because the
 * operator's own upload on the Contacts page changes the picture and leaves the
 * digest of the one before it, and a digest alone would replace that upload with
 * the shipped face.
 *
 * WHAT IT DOES NOT. Touch a picture whose digest names no shipped file (an
 * upload, a pack the operator installed, a harness agent's drawn picture, which
 * a seeded agent redraws on every boot): the original was never kept, so it
 * stays at 250 px until it is uploaded again. Touch an imported agent's picture
 * (its peer's). Touch a card whose picture changed between `prepare` and `run`.
 * Run again: the runner marks it, and a card made the new way is not a
 * candidate.
 */

import fs from "node:fs/promises";
import { type A2aSharedAvatarType, findA2aSharedAvatar } from "../a2a/profile/avatar-store.js";
import { encodeA2aSharedPicture } from "../a2a/profile/picture-encode.js";
import { AGENT_PICTURE_ENCODING, AGENT_PICTURE_MAX_EDGE } from "../agents/avatar-sizes.js";
import { type BundledPictureLocations, readBundledPictureSources } from "../agents/bundled-picture-sources.js";
import { isSamePicture } from "../agents/picture-likeness.js";
import {
  agentCardPictureDigestOf,
  agentCardPictureEncodingOf,
  readAgentCardNames,
} from "../flowdown/runtime/agent-card-names.js";
import { remakeEncodedAgentCardPictureSync } from "../flowdown/runtime/agent-card-picture.js";
import { contactAvatarKey } from "../flowdown/runtime/contact-avatar-key.js";
import { getContact } from "../flowdown/runtime/contacts.js";
import type { ContactAvatarSource } from "../flowdown/runtime/types.js";
import type { PlayerOneMigration, PlayerOneMigrationContext } from "./types.js";

export const AGENT_PICTURES_FULL_SIZE_ID = "2026-11-21-agent-pictures-full-size";

/** The stable name of the line that says how many pictures were made again. */
export const AGENT_PICTURES_FULL_SIZE_EVENT = "agent_pictures_full_size";

/** The stable name of the line for one picture that could not be. */
export const AGENT_PICTURE_FULL_SIZE_SKIPPED_EVENT = "agent_picture_full_size_skipped";

/** Who chose a picture the migration may make again. An imported agent's is its peer's, and is not. */
type OwnSource = Extract<ContactAvatarSource, "platform" | "operator">;

type Candidate = { agentId: string; contactId: string; digest: string; source: OwnSource };

/** One picture, made again by `prepare`. */
type PreparedPicture = Candidate & { picture: { bytes: Buffer; type: A2aSharedAvatarType } };

type AgentPicturesFullSizePrepared = { pictures: PreparedPicture[] };

/** The card's own picture (the platform's or the operator's), the digest it was made from and how it was encoded. */
function ownPictureOf(contactId: string): { digest: string; encoding: number; source: OwnSource } | undefined {
  const held = getContact(contactId);
  const digest = agentCardPictureDigestOf(held?.metadata);
  const source = held?.avatarSource;
  return held?.avatarRef && digest && (source === "platform" || source === "operator")
    ? { digest, encoding: agentCardPictureEncodingOf(held.metadata), source }
    : undefined;
}

/** The agents whose own picture was made the old way. */
function oldEncodedPictures(): Candidate[] {
  const found: Candidate[] = [];
  for (const [agentId, card] of readAgentCardNames()) {
    const held = ownPictureOf(card.contactId);
    if (held && held.encoding < AGENT_PICTURE_ENCODING) {
      found.push({ agentId, contactId: card.contactId, digest: held.digest, source: held.source });
    }
  }
  return found;
}

/** Whether the file the card keeps is still the shipped picture, not something the operator put there since. */
async function cardStillWearsPicture(contactId: string, shipped: Buffer): Promise<boolean> {
  const kept = findA2aSharedAvatar(contactAvatarKey(contactId));
  if (!kept) {
    return false;
  }
  try {
    return await isSamePicture(await fs.readFile(kept.filePath), shipped);
  } catch {
    return false;
  }
}

function readPrepared(context: PlayerOneMigrationContext): AgentPicturesFullSizePrepared | undefined {
  const value = context.prepared as AgentPicturesFullSizePrepared | undefined;
  return value && typeof value === "object" && Array.isArray(value.pictures) ? value : undefined;
}

/** Whether the card still holds the picture `prepare` read, filed as it was, and has not been made again. */
function stillOwed(face: PreparedPicture): boolean {
  const held = ownPictureOf(face.contactId);
  return (
    held !== undefined &&
    held.digest === face.digest &&
    held.source === face.source &&
    held.encoding < AGENT_PICTURE_ENCODING
  );
}

export function createAgentPicturesFullSizeMigration(
  deps: { locations?: () => BundledPictureLocations } = {},
): PlayerOneMigration {
  return {
    id: AGENT_PICTURES_FULL_SIZE_ID,
    introducedIn: "4.0.38",
    kind: "boot-once",
    prepare: async ({ log }): Promise<AgentPicturesFullSizePrepared> => {
      const candidates = oldEncodedPictures();
      const sources = await readBundledPictureSources(
        new Set(candidates.map((candidate) => candidate.digest)),
        deps.locations?.(),
      );
      const pictures: PreparedPicture[] = [];
      const skipped = (agentId: string, why: string) =>
        log.warn(`evt=${AGENT_PICTURE_FULL_SIZE_SKIPPED_EVENT} agent=${agentId}: ${why}, so it stays as it is`);
      for (const candidate of candidates) {
        const source = sources.get(candidate.digest);
        if (!source) {
          skipped(candidate.agentId, "no shipped file made it");
          continue;
        }
        // The operator's own choice is made again only while it is still the shipped picture.
        if (candidate.source === "operator" && !(await cardStillWearsPicture(candidate.contactId, source))) {
          skipped(
            candidate.agentId,
            "its picture is the operator's own and no longer the shipped one its digest names",
          );
          continue;
        }
        const encoded = await encodeA2aSharedPicture(source, AGENT_PICTURE_MAX_EDGE);
        if (encoded.ok) {
          pictures.push({ ...candidate, picture: encoded.picture });
        } else {
          skipped(candidate.agentId, `the shipped file would not re-encode (${encoded.reason})`);
        }
      }
      return { pictures };
    },
    run: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        // Rolled back and retried on the next boot, which prepares first.
        throw new Error("not prepared: the shipped pictures were not read on this boot");
      }
      let sharpened = 0;
      let operators = 0;
      for (const face of prepared.pictures) {
        // A picture changed since `prepare` is somebody's choice or a newer one.
        if (!stillOwed(face)) {
          continue;
        }
        const remade = remakeEncodedAgentCardPictureSync({
          contactId: face.contactId,
          picture: face.picture,
          source: face.source,
        });
        if (remade) {
          sharpened += 1;
          operators += face.source === "operator" ? 1 : 0;
        } else {
          context.log.warn(
            `evt=${AGENT_PICTURE_FULL_SIZE_SKIPPED_EVENT} agent=${face.agentId}: its picture could not be filed on its card`,
          );
        }
      }
      context.log.info(
        `evt=${AGENT_PICTURES_FULL_SIZE_EVENT} sharpened=${sharpened} operator=${operators} candidates=${prepared.pictures.length}: each of an agent's own pictures with a shipped source is kept at full size`,
      );
    },
    verify: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        return false;
      }
      // A picture with no shipped source, or one that would not re-encode, is
      // reported once and does not keep the step from being marked.
      return prepared.pictures.every((face) => !stillOwed(face));
    },
  };
}

export const migration: PlayerOneMigration = createAgentPicturesFullSizeMigration();
