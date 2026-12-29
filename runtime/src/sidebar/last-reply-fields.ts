/** The last reply as a chat's row carries it: always both fields, so a row that lost its reply says so. */
export type SidebarLastReply = { lastReply: string | null; lastReplyAt: string | null };

export function lastReplyFields(row: Partial<SidebarLastReply>): SidebarLastReply {
  return { lastReply: row.lastReply ?? null, lastReplyAt: row.lastReplyAt ?? null };
}
