import { toast } from "sonner";
import { clipTabTitle } from "@/components/panels/tab-title";
import type { PanelsApi } from "@/components/panels/usePanels";
import type { ChatItem, ChatItemTab } from "./chat-item";

const TOO_MANY_TABS = "This chat has 12 tabs open. Close one first.";
const NOT_OPENED = "The tab could not be opened.";

/** Shows an item in a tab beside its chat. False when the runtime refused, and the person has been told why. */
export async function openItemTab(panels: Pick<PanelsApi, "open">, { item, title, from }: { item: ChatItem; title: string; from?: string }): Promise<boolean> {
  const opened = await panels.open({ kind: item.kind, title: clipTabTitle(title), source: sourceOf(item, from) });
  // The runtime's own words are written for an agent.
  if (!opened.ok) toast.error(opened.code === "too_many_tabs" ? TOO_MANY_TABS : NOT_OPENED);
  return opened.ok;
}

function sourceOf(item: ChatItem, from: string | undefined): ChatItemTab["source"] {
  if (item.kind === "card") return { uiId: item.uiId };
  return { ...(item.list === undefined ? {} : { list: item.list }), ...(from === undefined ? {} : { from }) };
}
