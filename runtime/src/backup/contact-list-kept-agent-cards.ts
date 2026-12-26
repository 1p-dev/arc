// Importing the Main contact list over the one here replaces its contacts. An
// agent's card is the one home of its name, emoji and picture, so the card of
// an agent of this instance stays when the backup has no card for that agent:
// one made since the backup, or any agent when the backup is from before
// agents had cards. Only for an import into an instance in use; a full restore
// replaces the list whole.

import type { DatabaseSync } from "node:sqlite";
import { ENGRAM_AGENT_ID } from "../agents/policy/system-agents.js";
import { AGENT_CARD_CHANNEL, agentCardNameFromText } from "../flowdown/runtime/agent-card-names.js";
import { MAIN_CONTACT_LIST_ID } from "../flowdown/runtime/types.js";
import { sqlParams } from "../player-one-db/orchestration-store.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { agentHereCheck } from "./agent-here.js";

type Row = Record<string, unknown>;

export type KeptAgentCards = {
  /** The contacts here that stay as they are. */
  cardIds: ReadonlySet<string>;
  /** Their channels, whose ids no channel of the backup may take. */
  channelIds: ReadonlySet<string>;
  /** The backup's channels, without any link to an agent whose card stays. */
  channels: Row[];
};

/**
 * The agents the backup's list has a card for, as a reader of cards would find
 * it (`agent-card-names.ts`): the link names the agent's exact id, and its
 * contact is an agent's, not merged into another, with a name. Of two links to
 * one agent the later is the one the import leaves.
 */
function agentsWithCardIn(contacts: readonly Row[], channels: readonly Row[]): ReadonlySet<string> {
  const cards = new Map(
    contacts.map((row) => [
      textFromUnknown(row.id ?? ""),
      Number(row.isAgent) === 1 && !row.mergedInto && Boolean(agentCardNameFromText(textFromUnknown(row.displayName))),
    ]),
  );
  const linked = new Map<string, boolean>();
  for (const row of channels) {
    if (row.channel === AGENT_CARD_CHANNEL) {
      linked.set(textFromUnknown(row.address ?? ""), cards.get(textFromUnknown(row.contactId ?? "")) === true);
    }
  }
  return new Set([...linked].flatMap(([agentId, hasCard]) => (hasCard ? [agentId] : [])));
}

/**
 * The cards here that stay when the Main list is imported over this one, and
 * the backup's channels beside them. Engram's is not among them: it stays in
 * every restore (`withoutProtectedAgentCards`).
 */
export function agentCardsKeptByImport(
  db: DatabaseSync,
  bundle: { contacts: readonly Row[]; channels: Row[] },
): KeptAgentCards {
  const cards = db
    .prepare(
      `SELECT ch.address AS agentId, ch.contactId AS contactId
         FROM contact_channels ch JOIN contacts c ON c.id = ch.contactId
        WHERE ch.listId = ? AND ch.channel = ? AND c.isAgent = 1 AND c.mergedInto IS NULL`,
    )
    .all(...sqlParams(MAIN_CONTACT_LIST_ID, AGENT_CARD_CHANNEL)) as Array<{
    agentId: string;
    contactId: string;
  }>;
  const here = cards
    .map(({ agentId, contactId }) => ({ agentId: normalizeAgentId(agentId), contactId }))
    .filter(({ agentId }) => agentId !== ENGRAM_AGENT_ID);
  const inBackup = agentsWithCardIn(bundle.contacts, bundle.channels);
  const isAgentHere = agentHereCheck();
  const kept = here.filter(({ agentId }) => !inBackup.has(agentId) && isAgentHere(agentId));
  if (kept.length === 0) {
    return { cardIds: new Set(), channelIds: new Set(), channels: bundle.channels };
  }
  const agentIds = new Set(kept.map(({ agentId }) => agentId));
  const channelsOf = db.prepare("SELECT id FROM contact_channels WHERE contactId = ?");
  return {
    cardIds: new Set(kept.map(({ contactId }) => contactId)),
    channelIds: new Set(
      kept.flatMap(({ contactId }) => (channelsOf.all(contactId) as Array<{ id: string }>).map((row) => row.id)),
    ),
    channels: bundle.channels.filter(
      (row) =>
        row.channel !== AGENT_CARD_CHANNEL || !agentIds.has(normalizeAgentId(textFromUnknown(row.address ?? ""))),
    ),
  };
}

/**
 * A list has one primary contact of each kind. Where the backup brings one, a
 * kept card that was it stays, but no longer as the primary.
 */
export function yieldPrimaryToBackup(db: DatabaseSync, cardIds: ReadonlySet<string>, contacts: readonly Row[]): void {
  const kinds = new Set(
    contacts.flatMap((row) => (Number(row.isPrimary) === 1 && typeof row.kind === "string" ? [row.kind] : [])),
  );
  const yieldPlace = db.prepare("UPDATE contacts SET isPrimary = 0 WHERE id = ? AND kind = ? AND isPrimary = 1");
  for (const cardId of cardIds) {
    for (const kind of kinds) {
      yieldPlace.run(cardId, kind);
    }
  }
}
