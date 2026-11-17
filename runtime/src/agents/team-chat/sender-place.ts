import type { ArcTeamEntryReader } from "../../sessions/arc-team.js";
import { normalizeTeamChatSenderPlace, type TeamChatSenderPlace } from "../../sessions/team-chat.js";

/**
 * Where a sender sits, read from its own row when it sends: the position's
 * label, its role and its division (the one it belongs to, else the one it
 * leads). The runtime reads it, never the sender's words, so the receiver can
 * trust what it says of where the sender sits, which is all it says.
 *
 * Nothing for a session in no division (the main chat, a helper no start
 * placed, a member of a core team outside an arc), so a send outside an arc
 * carries no new field and reads as it always did. Never decides whether a
 * send may go: no send is refused for where either end sits. A row that cannot
 * be read gives none, and the send goes without it.
 */
export function readSenderPlace(senderKey: string, read: ArcTeamEntryReader): TeamChatSenderPlace | undefined {
  try {
    const row = read(senderKey);
    if (!row) {
      return undefined;
    }
    const division = row.arcTeam ?? row.arcTeamsLed?.[0];
    return division ? normalizeTeamChatSenderPlace({ label: row.label, role: row.role, division }) : undefined;
  } catch {
    // Best effort: a place that cannot be read costs the receiver a line, never the send.
    return undefined;
  }
}
