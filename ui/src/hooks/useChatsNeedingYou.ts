import { useMemo } from "react";
import { useQueries } from "@tanstack/react-query";
import type { InboxListItem } from "@/components/inbox-unified/inbox-items";
import { useInboxSourcesOptional } from "@/components/inbox-unified/inbox-sources-context";
import type { GatewayClient } from "@/gateway/client";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import type { SessionTeam } from "@/hooks/useSessionTeam";

/** Who leads a chat rarely changes; a mark that comes back reads it again after this long. */
const LEADS_STALE_MS = 5 * 60_000;

/**
 * The chat an Inbox item came from, or null when it names none. An agent's question names its chat and a flow's or a
 * job's does not. An approval names the chat its card stands in, which for a helper's is the lead's.
 */
export function chatOfInboxItem({ source }: Pick<InboxListItem, "source">): string | null {
  let key: unknown = null;
  if (source.type === "entry") {
    const from = source.row.raw?.source;
    if (from?.kind === "agent") key = from.sessionKey;
  } else if (source.type === "approval") {
    key = source.approval.request.askSessionKey || source.approval.request.sessionKey;
  } else if (source.type === "share") {
    key = source.request.sessionKey;
  }
  return (typeof key === "string" && key.trim()) || null;
}

/** Every chat above this one, lower-cased. */
async function readLeads(gateway: GatewayClient, sessionKey: string): Promise<string[]> {
  // Only the leads are used, so the answer builds the fewest helper rows it can: a limit of 0 means its default of 64.
  const response = await gateway.request("session_team.get", { sessionKey, helperLimit: 1 });
  if (!response.ok) throw new Error("The chat's leads could not be read.");
  const team = (response.payload as { team?: SessionTeam | null } | undefined)?.team;
  return (team?.leads ?? []).map((lead) => lead.key.toLowerCase());
}

/**
 * The chats that wait for the person, lower-cased: each chat something under the Inbox's "Needs you" came from, and
 * every chat above it, since a helper's row is often folded away under its lead's. The chat list's rows and the app
 * rail read this one value, so the two can't disagree.
 *
 * It knows what the page's Inbox holds: the selected project's items (or all projects'), and of the waiting entries the
 * newest page only (`INBOX_PAGE_LIMIT`). So a chat in the set waits for the person, but one that is missing may wait
 * too: never say "nothing waits" from it. Outside the Inbox's provider it is empty.
 */
export function useChatsNeedingYou(): ReadonlySet<string> {
  const needsYou = useInboxSourcesOptional()?.needsYou;
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  // The items are new objects on every tick of the Inbox's clock; as one text the same chats stay the same value.
  const asked = JSON.stringify([...new Set((needsYou ?? []).map(chatOfInboxItem).filter((key) => key !== null))].sort());
  const chats = useMemo(() => JSON.parse(asked) as string[], [asked]);
  // Read as they are and not through `combine`, which can hand back the leads of a chat that is no longer asked.
  const leads = useQueries({
    queries: chats.map((sessionKey) => ({
      queryKey: ["chat-leads", sessionKey],
      queryFn: () => readLeads(gateway, sessionKey),
      enabled: status === "connected",
      staleTime: LEADS_STALE_MS,
      // A chat whose leads can't be read is still marked itself.
      retry: false,
    })),
  });
  const marked = JSON.stringify([...new Set([...chats.map((key) => key.toLowerCase()), ...leads.flatMap((lead) => lead.data ?? [])])].sort());
  return useMemo(() => new Set(JSON.parse(marked) as string[]), [marked]);
}
