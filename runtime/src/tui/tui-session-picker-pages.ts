import type { GatewayChatClient, GatewaySessionList } from "./gateway-chat.js";

/**
 * The most sessions the `/sessions` picker loads. It used to ask for every
 * session of the agent in one call, each with a transcript head and tail read
 * for its title and preview. Now it reads the most recent ones a page at a
 * time; an older session is still one `/session <key>` away.
 */
export const TUI_SESSION_PICKER_MAX = 500;
const TUI_SESSION_PICKER_PAGE = 100;

export type SessionPickerRows = {
  sessions: GatewaySessionList["sessions"];
  /** Sessions that match, including the ones past the picker's bound. */
  total: number;
  /** True when sessions beyond `TUI_SESSION_PICKER_MAX` were left unloaded. */
  truncated: boolean;
};

/** Page through the agent's sessions, newest first, up to the picker's bound. */
export async function loadSessionPickerRows(
  client: Pick<GatewayChatClient, "listSessions">,
  params: { agentId?: string },
): Promise<SessionPickerRows> {
  const sessions: GatewaySessionList["sessions"] = [];
  let total = 0;
  let cursor: string | undefined;
  do {
    const page = await client.listSessions({
      includeGlobal: false,
      includeUnknown: false,
      includeDerivedTitles: true,
      includeLastMessage: true,
      agentId: params.agentId,
      limit: Math.min(TUI_SESSION_PICKER_PAGE, TUI_SESSION_PICKER_MAX - sessions.length),
      cursor,
    });
    sessions.push(...page.sessions);
    total = typeof page.total === "number" ? page.total : sessions.length;
    cursor = page.sessions.length > 0 ? page.nextCursor : undefined;
  } while (cursor && sessions.length < TUI_SESSION_PICKER_MAX);
  return { sessions, total, truncated: Boolean(cursor) };
}
