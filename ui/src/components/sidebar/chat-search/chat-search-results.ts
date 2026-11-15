import type { SearchHit } from "@/gateway/jobsApi";
import { chatTitleOrDefault } from "@/components/session-helpers";
import { isForgeBootstrapMessage } from "@/lib/forgeBootstrap";
import { isHiddenKickoffMessage } from "@/lib/hiddenKickoff";
import { groupSearchHits } from "@/lib/search-hit-groups";

/**
 * What the sidebar's chat search asks for and what it draws (Frank, 2026-11-15): the /search page's search, chats
 * only, one row per chat in the search's own order, at most fifteen, with no "more from this chat", no related
 * items and no sub-links. The fold is the Search page's (`groupSearchHits`); this keeps each chat's head and drops
 * the rest.
 */

/** The most chats the panel shows (Frank, 2026-11-15: "we'll show max 15 results"). */
export const SIDEBAR_SEARCH_MAX_CHATS = 15;

/**
 * Hits asked for, so that fifteen different chats usually remain once each chat's hits are folded into one: the
 * /search page's Chats tab asks for the same 80.
 */
export const SIDEBAR_SEARCH_HIT_LIMIT = 80;

/** The chat types a chat search reads, as the /search page's Chats tab filters them. */
const CHAT_TYPES_FILTER = `type = "session" OR type = "session_message" OR type = "compaction_report"`;

/** The sidebar's scope, as the chat list below the field reads it. */
export interface SidebarChatSearchScope {
  /** The agent scope row's agent, or null for All agents. */
  agentId: string | null;
  /** The project row's project, or undefined under All projects (or with Projects off). */
  projectId: string | undefined;
}

/**
 * The search's filter for a scope: chats only, narrowed to the agent the agent row shows, as the /search page
 * narrows its Chats tab to `?agent=`. The project rides `projectId`, which the runtime turns into the project's
 * chat membership, as the list's own `sidebar.chats.list` does.
 */
export function sidebarChatSearchFilter(agentId: string | null): string {
  if (!agentId) return `(${CHAT_TYPES_FILTER})`;
  return `(${CHAT_TYPES_FILTER}) AND (agent_id = ${JSON.stringify(agentId)})`;
}

/** A run of a hit's text: the words the search matched (`<mark>` in the index's highlight) and the rest. */
export interface HighlightPart {
  text: string;
  match: boolean;
}

/**
 * Splits the index's highlighted text into runs. The index marks matches with literal `<mark>` and `</mark>` and
 * leaves everything else as the chat's own words, `<` included, so nothing else is read as markup: the runs are
 * drawn as text, never as HTML.
 */
export function highlightParts(formatted: string): HighlightPart[] {
  const parts: HighlightPart[] = [];
  let match = false;
  for (const piece of formatted.split(/(<mark>|<\/mark>)/)) {
    if (piece === "<mark>") match = true;
    else if (piece === "</mark>") match = false;
    else if (piece) parts.push({ text: piece, match });
  }
  return parts;
}

/** One chat in the panel. */
export interface SidebarChatSearchRow {
  sessionKey: string;
  /** The chat's title as the index has it, without highlight. */
  title: string;
  /** The best matching message's words, with the matched ones marked; null when only the title matched. */
  snippet: HighlightPart[] | null;
}

const CHAT_HIT_TYPES: ReadonlySet<string> = new Set(["session", "session_message", "compaction_report"]);

/** A hit the operator could never see in the chat: a hidden kickoff turn or a Forge bootstrap turn. */
function isHiddenTurn(hit: SearchHit): boolean {
  if (hit.type !== "session_message") return false;
  const body = hit.body ?? "";
  return isHiddenKickoffMessage(body) || isForgeBootstrapMessage(body);
}

function plain(text: string | undefined): string {
  return (text ?? "").replace(/<\/?mark>/g, "");
}

/** The chat's title as the /search page reads it: the hits' chat title, else a chat hit's own title. */
function titleOf(hits: readonly SearchHit[]): string {
  return chatTitleOrDefault(...hits.map((hit) => plain(hit.session_title)), ...hits.map((hit) => plain(hit.title)));
}

function snippetOf(hits: readonly SearchHit[]): HighlightPart[] | null {
  for (const hit of hits) {
    if (hit.type === "session") continue;
    const formatted = (hit._formatted?.body ?? hit.body ?? "").replace(/\s+/g, " ").trim();
    if (formatted) return highlightParts(formatted);
  }
  return null;
}

/**
 * The panel's rows: one per chat, the chat placed where its best hit ranked, its snippet from its best message.
 * Hits outside a chat, and turns nobody sees, are dropped; a chat whose every hit was such a turn goes with them.
 * Keys that differ only in case are one chat, as the sidebar's rows compare them.
 */
export function sidebarChatSearchRows(hits: readonly SearchHit[]): SidebarChatSearchRow[] {
  const visible = hits.filter((hit) => CHAT_HIT_TYPES.has(hit.type) && !isHiddenTurn(hit));
  const rows: SidebarChatSearchRow[] = [];
  const seen = new Set<string>();
  for (const group of groupSearchHits(visible)) {
    if (!group.key.startsWith("chat:")) continue;
    const sessionKey = group.key.slice("chat:".length);
    const folded = sessionKey.toLowerCase();
    if (seen.has(folded)) continue;
    seen.add(folded);
    rows.push({ sessionKey, title: titleOf(group.hits), snippet: snippetOf(group.hits) });
    if (rows.length === SIDEBAR_SEARCH_MAX_CHATS) break;
  }
  return rows;
}
