/**
 * Give the harness agents an instance already has their harness's picture, once, where their harness has a mark now
 * that it had none of when they were made (`agents/agent-harness/picture.ts`).
 *
 * WHY. An agent on a harness with no mark was given its domain's face when it was made (`registry/create.ts`). Antigravity
 * CLI had no mark until this build, so its agents wear a domain face (Frank, 27 Nov 2026: "make sure we get the
 * antigravity agent avatar right, it's on the default one now"). From this build it has one, and a new agent on it gets
 * it when it is made.
 *
 * WHAT IT DOES. Every agent with a row of `agent_harness` (1p.db) whose card has no picture, or still has the domain
 * face the platform gave it (its digest is one of those faces'), and whose harness has a mark, gets a picture drawn
 * from that mark, as the platform's choice with its digest, through the same steps as the 21 Nov one
 * (`2026-11-21-harness-agent-pictures.ts`), which never replace a picture the operator chose.
 *
 * WHAT IT DOES NOT. Touch any other picture: one the operator chose, one a pack gave, or one already drawn from a mark.
 * Run again: a picture changed afterwards stays as it is.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { listAgentHarnesses } from "../agents/agent-harness/store.js";
import { DOMAIN_FACE_ASSETS } from "../agents/registry/domain-faces.js";
import {
  agentCardPictureDigestOf,
  agentPictureDigest,
  readAgentCardNames,
} from "../flowdown/runtime/agent-card-names.js";
import { getContact } from "../flowdown/runtime/contacts.js";
import {
  createHarnessAgentPicturesMigration,
  type HarnessAgentPictureCandidate,
} from "./2026-11-21-harness-agent-pictures.js";
import type { PlayerOneMigration } from "./types.js";

export const HARNESS_AGENT_MARKS_ID = "2026-11-27-harness-agent-marks";

/** The digests of the domain faces this build carries; a face it cannot read is left out. */
async function domainFaceDigests(assetsDir: string): Promise<Set<string>> {
  const digests = new Set<string>();
  for (const asset of DOMAIN_FACE_ASSETS) {
    try {
      digests.add(agentPictureDigest(await fs.readFile(path.join(assetsDir, asset))));
    } catch {
      // Not in this build: no card can be matched to it.
    }
  }
  return digests;
}

/** The harness agents with a card that has no picture, or the domain face the platform gave it. */
export async function harnessAgentsOnDomainFaces(assetsDir: string): Promise<HarnessAgentPictureCandidate[]> {
  const faces = await domainFaceDigests(assetsDir);
  const cards = readAgentCardNames();
  const found: HarnessAgentPictureCandidate[] = [];
  for (const row of listAgentHarnesses()) {
    const card = cards.get(row.agentId);
    if (!card) {
      continue;
    }
    const contact = card.avatarRef ? getContact(card.contactId) : undefined;
    const onFace = contact?.avatarSource === "platform" && faces.has(agentCardPictureDigestOf(contact.metadata) ?? "");
    if (!card.avatarRef || onFace) {
      found.push({ agentId: row.agentId, contactId: card.contactId, harness: row.harness });
    }
  }
  return found;
}

export function createHarnessAgentMarksMigration(deps: { avatarAssetsDir?: () => string } = {}): PlayerOneMigration {
  return createHarnessAgentPicturesMigration({
    ...deps,
    id: HARNESS_AGENT_MARKS_ID,
    introducedIn: "4.0.41",
    candidates: harnessAgentsOnDomainFaces,
    given: "each harness agent on a domain face or none, whose harness has a mark now, has its harness's picture",
  });
}

export const migration: PlayerOneMigration = createHarnessAgentMarksMigration();
