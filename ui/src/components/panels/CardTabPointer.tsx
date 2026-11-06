import { PanelRight } from "lucide-react";
import { requestPanelsReveal } from "@/lib/panels-reveal";
import { usePanels } from "./usePanels";

/**
 * Where a card the agent put in a tab stands in the transcript (private-repo/1p/plans/panels/ phase 3): one line naming it, and a
 * button that brings its tab forward, or opens it again when the person closed it. Its own fixed height and no card
 * markers, so the thread's reveal never waits on it as it would on a card still loading (ui-cards BUILD.md, "Read by
 * the shell"), and nothing heavy is imported: it is drawn in the eager chat code.
 */
export function CardTabPointer({ uiId, sessionKey, title }: { uiId: string; sessionKey?: string; title?: string }) {
  const panels = usePanels(sessionKey);
  const tab = panels.state.tabs.find((t) => t.kind === "card" && t.source.uiId === uiId);
  const name = tab?.title || title || "Card";
  const show = () => {
    if (!sessionKey) return;
    if (tab) panels.focus(tab.id);
    else void panels.open({ kind: "card", title: name.slice(0, 24), source: { uiId } });
    requestPanelsReveal(sessionKey);
  };
  return (
    <div data-card-tab-pointer={uiId} className="my-2 flex h-9 max-w-full items-center gap-2 text-sm text-muted-foreground">
      <PanelRight className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
      <span className="min-w-0 truncate">
        <span className="font-medium text-foreground">{name}</span> is in a tab beside the chat
      </span>
      {sessionKey ? (
        <button
          type="button"
          onClick={show}
          className="inline-flex h-7 shrink-0 items-center rounded-full border border-border px-3 text-xs font-medium text-foreground hover:bg-accent"
        >
          {tab ? "Show" : "Open again"}
        </button>
      ) : null}
    </div>
  );
}
