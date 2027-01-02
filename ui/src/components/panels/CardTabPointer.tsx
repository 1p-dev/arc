import { chatItemKey } from "@/components/chat-items/chat-item";
import { ItemLine } from "@/components/chat-items/ItemLine";
import { requestPanelsReveal } from "@/lib/panels-reveal";
import { clipTabTitle } from "./tab-title";
import { usePanels } from "./usePanels";

/**
 * Where a card the agent put in a tab stands in the transcript (private-repo/1p/plans/panels/ phase 3): one line naming it, and a
 * button that brings its tab forward, or opens it again when the person closed it.
 */
export function CardTabPointer({ uiId, sessionKey, title }: { uiId: string; sessionKey?: string; title?: string }) {
  const panels = usePanels(sessionKey);
  const tab = panels.state.tabs.find((t) => t.kind === "card" && t.source.uiId === uiId);
  const name = tab?.title || title || "Card";
  const show = () => {
    if (!sessionKey) return;
    if (tab) panels.focus(tab.id);
    else void panels.open({ kind: "card", title: clipTabTitle(name), source: { uiId } });
    requestPanelsReveal(sessionKey);
  };
  return <ItemLine itemKey={chatItemKey({ kind: "card", uiId })} name={name} action={sessionKey ? { label: tab ? "Show" : "Open again", run: show } : undefined} />;
}
