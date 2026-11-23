/**
 * Whose name draws over a message. The operator's own words and the chat's own agent's replies are plain, and in
 * compact and hide their names are left out. A name is needed once anyone else takes part: counted over the whole
 * thread, so names do not appear and vanish as you scroll, and once one is needed every name shows, so the chat reads
 * consistently.
 */
import type { RowClass } from "./classify-row";
import type { LayoutRow } from "./types";

function custom(row: LayoutRow): Record<string, unknown> {
  return row.metadata?.custom ?? {};
}

/** A user row from someone other than the operator: a person or agent from outside this installation, a caller, a local source. */
function isOutsider(row: LayoutRow): boolean {
  const meta = custom(row);
  return Boolean(meta.remotePeer || meta.caller || meta.localSource);
}

/**
 * Whether a row is by someone other than the operator and the chat's own agent: a teammate or an agent from outside
 * (a message between agents), a guest or caller, another agent's reply, an imported or scheduled reply, a voice line.
 */
export function isOtherParticipant(row: LayoutRow, cls: RowClass, ownAgentId: string | null | undefined): boolean {
  if (cls.kind === "team") {
    if (cls.names.length > 0) return true;
    return ownAgentId ? cls.agentIds.some((id) => id !== ownAgentId) : cls.agentIds.length > 1;
  }
  if (cls.kind === "user") return isOutsider(row);
  if (cls.kind !== "reply") return false;
  // A failed attempt is the chat's own agent's.
  return !cls.authorKey.startsWith("failed:") && cls.authorKey !== `agent:${ownAgentId ?? ""}`;
}

/** Whether the thread has anyone besides the operator and the chat's own agent in it. */
export function threadHasOtherParticipant(
  rows: readonly LayoutRow[],
  classes: readonly RowClass[],
  ownAgentId: string | null | undefined,
): boolean {
  return rows.some((row, index) => isOtherParticipant(row, classes[index], ownAgentId));
}
