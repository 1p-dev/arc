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
 * WHAT IT DOES. Every agent card whose picture is the platform's (`avatarSource`
 * `platform`), with a recorded digest and an encoding older than the current
 * one, is made again from the shipped file that digest names: a core or domain
 * asset, a harness's mark, a spare-pool face, a catalogue pack's avatar
 * (`agents/bundled-picture-sources.ts`). `prepare` finds and re-encodes them;
 * `run` files them (`fileEncodedAgentCardPictureSync`, which never replaces a
 * picture the operator chose and records the new encoding). One line says how
 * many (`evt=agent_pictures_full_size`).
 *
 * WHAT IT DOES NOT. Touch a picture the operator chose, whoever's bytes it
 * is. Touch a picture whose digest names no shipped file (an upload, a pack
 * the operator installed): the original was never kept, so it stays at 250 px
 * until it is uploaded again. Touch a card whose picture changed between
 * `prepare` and `run`. Run again: the runner marks it, and a card made the new
 * way is not a candidate.
 */

import type { A2aSharedAvatarType } from "../a2a/profile/avatar-store.js";
import { encodeA2aSharedPicture } from "../a2a/profile/picture-encode.js";
import { AGENT_PICTURE_ENCODING } from "../agents/avatar-sizes.js";
import { normaliseAvatarImage } from "../agents/avatar-upload.js";
import { type BundledPictureLocations, readBundledPictureSources } from "../agents/bundled-picture-sources.js";
import {
  agentCardPictureDigestOf,
  agentCardPictureEncodingOf,
  readAgentCardNames,
} from "../flowdown/runtime/agent-card-names.js";
import { fileEncodedAgentCardPictureSync } from "../flowdown/runtime/agent-card-picture.js";
import { getContact } from "../flowdown/runtime/contacts.js";
import type { PlayerOneMigration, PlayerOneMigrationContext } from "./types.js";

export const AGENT_PICTURES_FULL_SIZE_ID = "2026-11-21-agent-pictures-full-size";

/** The stable name of the line that says how many pictures were made again. */
export const AGENT_PICTURES_FULL_SIZE_EVENT = "agent_pictures_full_size";

/** The stable name of the line for one picture that could not be. */
export const AGENT_PICTURE_FULL_SIZE_SKIPPED_EVENT = "agent_picture_full_size_skipped";

type Candidate = { agentId: string; contactId: string; digest: string };

/** One picture, made again by `prepare`. */
type PreparedPicture = Candidate & { picture: { bytes: Buffer; type: A2aSharedAvatarType } };

type AgentPicturesFullSizePrepared = { pictures: PreparedPicture[] };

/** The card's platform picture and the digest it was made from, or undefined when it is not one. */
function platformPictureOf(contactId: string): { digest: string; encoding: number } | undefined {
  const held = getContact(contactId);
  const digest = agentCardPictureDigestOf(held?.metadata);
  return held?.avatarRef && held.avatarSource === "platform" && digest
    ? { digest, encoding: agentCardPictureEncodingOf(held.metadata) }
    : undefined;
}

/** The agents whose platform picture was made the old way. */
function oldEncodedPictures(): Candidate[] {
  const found: Candidate[] = [];
  for (const [agentId, card] of readAgentCardNames()) {
    const held = platformPictureOf(card.contactId);
    if (held && held.encoding < AGENT_PICTURE_ENCODING) {
      found.push({ agentId, contactId: card.contactId, digest: held.digest });
    }
  }
  return found;
}

/** A shipped file, re-encoded: a bitmap as it is, an SVG (a harness's mark) drawn as one first. */
async function encodeShipped(bytes: Buffer) {
  const direct = await encodeA2aSharedPicture(bytes);
  if (direct.ok || direct.reason !== "not_an_image") {
    return direct;
  }
  const drawn = await normaliseAvatarImage(bytes);
  return drawn.ok ? await encodeA2aSharedPicture(drawn.webp) : direct;
}

function readPrepared(context: PlayerOneMigrationContext): AgentPicturesFullSizePrepared | undefined {
  const value = context.prepared as AgentPicturesFullSizePrepared | undefined;
  return value && typeof value === "object" && Array.isArray(value.pictures) ? value : undefined;
}

/** Whether the card still holds the picture `prepare` read and has not been made again. */
function stillOwed(face: PreparedPicture): boolean {
  const held = platformPictureOf(face.contactId);
  return held !== undefined && held.digest === face.digest && held.encoding < AGENT_PICTURE_ENCODING;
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
      for (const candidate of candidates) {
        const source = sources.get(candidate.digest);
        const encoded = source ? await encodeShipped(source) : undefined;
        if (encoded?.ok) {
          pictures.push({ ...candidate, picture: encoded.picture });
        } else {
          log.warn(
            `evt=${AGENT_PICTURE_FULL_SIZE_SKIPPED_EVENT} agent=${candidate.agentId}: ${
              source ? `the shipped file would not re-encode (${encoded?.reason})` : "no shipped file made it"
            }, so it stays as it is`,
          );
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
      for (const face of prepared.pictures) {
        // A picture changed since `prepare` is somebody's choice or a newer one.
        if (!stillOwed(face)) {
          continue;
        }
        const filed = fileEncodedAgentCardPictureSync({
          contactId: face.contactId,
          picture: face.picture,
          source: "platform",
          digest: face.digest,
        });
        if (filed) {
          sharpened += 1;
        } else {
          context.log.warn(
            `evt=${AGENT_PICTURE_FULL_SIZE_SKIPPED_EVENT} agent=${face.agentId}: its picture could not be filed on its card`,
          );
        }
      }
      context.log.info(
        `evt=${AGENT_PICTURES_FULL_SIZE_EVENT} sharpened=${sharpened} candidates=${prepared.pictures.length}: each platform picture with a shipped source is kept at full size`,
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
