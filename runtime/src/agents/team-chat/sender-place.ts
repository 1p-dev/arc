import type { ArcTeamEntryReader } from "../../sessions/arc-team.js";
import { normalizeTeamChatSenderPlace, type TeamChatSenderPlace } from "../../sessions/team-chat.js";

/**
 * Where a sender sits, read from its own row when it sends: the position's
 * label, its role and its division (the one it belongs to, else the one it
 * leads). The runtime reads it, never the sender, so the receiver can trust
 * what it says of where the sender sits, which is all it says.
 *
 * Nothing for a session with neither a role nor a division, so a send outside
 * an arc carries no new field and reads as it always did. Never decides
 * whether a send may go: no send is refused for where either end sits. A
 * row that cannot be read gives none, and the send goes without it.
 */
export function readSenderPlace(senderKey: string, read: ArcTeamEntryReader): TeamChatSenderPlace | undefined {
  try {
    const row = read(senderKey);
    if (!row) {
      return undefined;
    }
    return normalizeTeamChatSenderPlace({
      label: row.label,
      role: row.role,
      division: row.arcTeam ?? row.arcTeamsLed?.[0],
    });
  } catch {
    // Best effort: a place that cannot be read costs the receiver a line, never the send.
    return undefined;
  }
}
