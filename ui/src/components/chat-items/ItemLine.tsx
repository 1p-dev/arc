import { useId } from "react";
import { AppWindow, PanelRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ChatItemPlace } from "./chat-item";
import { useFocusAfterMove } from "./focus-after-move";

/**
 * What stands in the transcript for an item shown somewhere else: one line that names it, says where it is, and has one
 * button. Its own fixed height and no card markers, so the thread's reveal never waits on it as it would on a card still
 * loading, and nothing heavy is imported: it is drawn in the eager chat code.
 */
export function ItemLine({
  itemKey,
  name,
  where = "panel",
  action,
}: {
  itemKey: string;
  name: string;
  where?: Exclude<ChatItemPlace, "chat">;
  action?: { label: string; run: () => void };
}) {
  const button = useFocusAfterMove(itemKey);
  const words = useId();
  const Icon = where === "window" ? AppWindow : PanelRight;
  return (
    <div data-item-line={itemKey} className="my-2 flex h-9 max-w-full items-center gap-2 text-sm text-muted-foreground">
      <Icon className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
      <span id={words} className="min-w-0 truncate">
        <span className="font-medium text-foreground">{name}</span> {where === "window" ? "is in its own window" : "is in a tab beside the chat"}
      </span>
      {action ? (
        <Button ref={button} type="button" variant="outline" onClick={action.run} aria-describedby={words} className="h-7 shrink-0 px-3 py-0 text-xs">
          {action.label}
        </Button>
      ) : null}
    </div>
  );
}
