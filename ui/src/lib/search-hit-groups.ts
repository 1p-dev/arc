import type { SearchHit } from "@/gateway/jobsApi";

/**
 * The Search page's "All" results, folded the way a web search folds one
 * site's pages: every hit from one chat becomes one result, placed where the
 * chat's best hit ranked, showing its first few hits and a "more from this
 * chat" for the rest. Listed one row per message, a chat that matched often
 * filled the page with rows that all carried its title and looked like copies.
 *
 * Hits that belong to no chat (jobs, files, skills) each stay a result of their own.
 */

/** The full-text types that come from a chat's transcript. */
const CHAT_HIT_TYPES: ReadonlySet<string> = new Set(["session", "session_message", "compaction_report"]);

/** How many of a chat's hits a result shows before "more from this chat". */
export const SEARCH_GROUP_VISIBLE_HITS = 2;

export type SearchHitGroup = {
  /** Stable React key: `chat:<session key>`, or `hit:<id>` for a hit of its own. */
  key: string;
  /** The group's hits in the index's rank order; the first heads the result. */
  hits: SearchHit[];
};

/** The chat a hit belongs to, or undefined for a hit that is no chat's or names none. */
function chatKeyOf(hit: SearchHit): string | undefined {
  if (!CHAT_HIT_TYPES.has(hit.type)) return undefined;
  // A message's or report's source_id is not its chat's key; only a chat hit's own is.
  const key = hit.session_key ?? (hit.type === "session" ? hit.source_id : undefined);
  return key?.trim() || undefined;
}

/** Fold the hits into results, keeping the index's order of first appearance. */
export function groupSearchHits(hits: readonly SearchHit[]): SearchHitGroup[] {
  const groups: SearchHitGroup[] = [];
  const byChat = new Map<string, SearchHitGroup>();
  for (const hit of hits) {
    const chatKey = chatKeyOf(hit);
    if (!chatKey) {
      groups.push({ key: `hit:${hit.id}`, hits: [hit] });
      continue;
    }
    const existing = byChat.get(chatKey);
    if (existing) {
      existing.hits.push(hit);
      continue;
    }
    const group: SearchHitGroup = { key: `chat:${chatKey}`, hits: [hit] };
    byChat.set(chatKey, group);
    groups.push(group);
  }
  return groups;
}
