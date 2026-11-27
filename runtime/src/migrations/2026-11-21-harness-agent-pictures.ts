/**
 * Give the harness agents an instance already has a picture of their own,
 * made from their harness's logo, once (`agents/agent-harness/picture.ts`).
 *
 * WHY. Until this build a harness agent was made with no picture, and the UI
 * guessed one from its harness: the agents page drew the logo, while the
 * agent's own page drew its name's first letter (Frank, 21 Nov 2026: "it
 * should just be a regular avatar - make an avatar from the template avatar
 * (the logo) as normal - so each has their own and can be changed"). From
 * this build a harness agent gets the logo as its first picture when it is
 * made, and the seeded `claude` and `codex` keep theirs on every boot, so the
 * guess is gone.
 *
 * WHAT IT DOES. Every agent with a row of `agent_harness` (1p.db) whose card
 * has no picture, and whose harness has a mark, gets a picture drawn from that
 * mark, as the platform's choice with its digest: the one a boot of a seeded
 * agent then finds unchanged. `prepare` draws and re-encodes the
 * pictures (`composeHarnessPicture`, as creation does); `run` files them
 * (`fileEncodedAgentCardPictureSync`, which never replaces a picture the
 * operator chose). One line says how many (`evt=harness_agent_pictures`), and
 * one per agent left without (`evt=harness_agent_picture_skipped`).
 *
 * WHAT IT DOES NOT. Touch a card that has a picture, whoever chose it. Give a
 * picture to an agent whose harness has no SVG mark (Gemini CLI, OpenCode): it keeps the
 * face it has. Run again: a picture removed afterwards stays removed, unless
 * the agent is a seeded one, which follows its logo as a core agent follows
 * its asset.
 */

import type { A2aSharedAvatarType } from "../a2a/profile/avatar-store.js";
import { encodeA2aSharedPicture } from "../a2a/profile/picture-encode.js";
import { composeHarnessPicture } from "../agents/agent-harness/picture.js";
import { listAgentHarnesses } from "../agents/agent-harness/store.js";
import { AGENT_PICTURE_MAX_EDGE } from "../agents/avatar-sizes.js";
import { resolveAvatarAssetsDir } from "../canon/avatar-assets.js";
import type { HarnessId } from "../canon/harnesses/index.js";
import { agentCardPictureDigestOf, readAgentCardNames } from "../flowdown/runtime/agent-card-names.js";
import { fileEncodedAgentCardPictureSync } from "../flowdown/runtime/agent-card-picture.js";
import { getContact } from "../flowdown/runtime/contacts.js";
import type { PlayerOneMigration, PlayerOneMigrationContext } from "./types.js";

export const HARNESS_AGENT_PICTURES_ID = "2026-11-21-harness-agent-pictures";

/** The stable name of the line that says how many harness agents were given a picture. */
export const HARNESS_AGENT_PICTURES_EVENT = "harness_agent_pictures";

/** The stable name of the line for one harness agent left without. */
export const HARNESS_AGENT_PICTURE_SKIPPED_EVENT = "harness_agent_picture_skipped";

/** One harness agent's picture, read and re-encoded by `prepare`. */
type PreparedPicture = {
  agentId: string;
  contactId: string;
  picture: { bytes: Buffer; type: A2aSharedAvatarType };
  digest: string;
};

type HarnessAgentPicturesPrepared = { pictures: PreparedPicture[] };

/** A harness agent a step gives its harness's picture to. */
export type HarnessAgentPictureCandidate = { agentId: string; contactId: string; harness: HarnessId };

/** The harness agents with a card and no picture. */
async function pictureless(): Promise<HarnessAgentPictureCandidate[]> {
  const cards = readAgentCardNames();
  const found: HarnessAgentPictureCandidate[] = [];
  for (const row of listAgentHarnesses()) {
    const card = cards.get(row.agentId);
    if (card && !card.avatarRef) {
      found.push({ agentId: row.agentId, contactId: card.contactId, harness: row.harness });
    }
  }
  return found;
}

function readPrepared(context: PlayerOneMigrationContext): HarnessAgentPicturesPrepared | undefined {
  const value = context.prepared as HarnessAgentPicturesPrepared | undefined;
  return value && typeof value === "object" && Array.isArray(value.pictures) ? value : undefined;
}

/**
 * The step, by default this one. Another step that gives harness agents their harness's picture once (a later mark)
 * names its own `id`, `introducedIn`, the agents it gives one to (`candidates`) and what its line says they had.
 */
export function createHarnessAgentPicturesMigration(
  deps: {
    avatarAssetsDir?: () => string;
    id?: string;
    introducedIn?: string;
    candidates?: (assetsDir: string) => Promise<HarnessAgentPictureCandidate[]>;
    given?: string;
  } = {},
): PlayerOneMigration {
  return {
    id: deps.id ?? HARNESS_AGENT_PICTURES_ID,
    introducedIn: deps.introducedIn ?? "4.0.38",
    kind: "boot-once",
    prepare: async ({ log }): Promise<HarnessAgentPicturesPrepared> => {
      const assetsDir = (deps.avatarAssetsDir ?? resolveAvatarAssetsDir)();
      const pictures: PreparedPicture[] = [];
      for (const { agentId, contactId, harness } of await (deps.candidates ?? pictureless)(assetsDir)) {
        const skipped = (reason: string) =>
          log.warn(
            `evt=${HARNESS_AGENT_PICTURE_SKIPPED_EVENT} agent=${agentId} harness=${harness}: its harness's mark gave no picture (${reason})`,
          );
        const logo = await composeHarnessPicture(harness, assetsDir);
        if (!logo.ok) {
          if (logo.reason !== "no_mark") {
            skipped(logo.reason);
          }
          continue;
        }
        const encoded = await encodeA2aSharedPicture(logo.bytes, AGENT_PICTURE_MAX_EDGE);
        if (!encoded.ok) {
          skipped(encoded.reason);
          continue;
        }
        pictures.push({ agentId, contactId, picture: encoded.picture, digest: logo.digest });
      }
      return { pictures };
    },
    run: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        // Rolled back and retried on the next boot, which prepares first.
        throw new Error("not prepared: the harnesses' marks were not read on this boot");
      }
      let given = 0;
      for (const face of prepared.pictures) {
        const filed = fileEncodedAgentCardPictureSync({
          contactId: face.contactId,
          picture: face.picture,
          source: "platform",
          digest: face.digest,
        });
        if (filed) {
          given += 1;
        } else {
          context.log.warn(
            `evt=${HARNESS_AGENT_PICTURE_SKIPPED_EVENT} agent=${face.agentId}: its picture could not be filed on its card`,
          );
        }
      }
      context.log.info(
        `evt=${HARNESS_AGENT_PICTURES_EVENT} given=${given}: ${deps.given ?? "each harness agent made before this build with no picture has its harness's logo"}`,
      );
    },
    verify: (context) => {
      const prepared = readPrepared(context);
      if (!prepared) {
        return false;
      }
      // A mark that could not be read or re-encoded is reported once and does
      // not keep the step from being marked.
      // The card holds the drawn picture itself, so a card that had another picture (a later step's domain face) is
      // not taken as done before it runs; one the operator chose in its place is theirs and counts.
      const cards = readAgentCardNames();
      return prepared.pictures.every((face) => {
        const card = cards.get(face.agentId);
        const contact = card?.avatarRef ? getContact(card.contactId) : undefined;
        return contact?.avatarSource === "operator" || agentCardPictureDigestOf(contact?.metadata) === face.digest;
      });
    },
  };
}

export const migration: PlayerOneMigration = createHarnessAgentPicturesMigration();
