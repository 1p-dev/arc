import { BookOpen, FileText, StickyNote, Wrench, X, type LucideIcon } from "lucide-react";
import { TOUCH_REACH } from "@/components/chat/model-picker/pickerStyles";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { PinnedItem } from "./pins-answer";
import { addedText, itemName, KIND_LABEL, sizeText, unreadableText } from "./pinned-words";

const KIND_ICON: Record<PinnedItem["kind"], LucideIcon> = {
  file: FileText,
  text: StickyNote,
  skill: BookOpen,
  tool: Wrench,
};

/**
 * One pinned item on the section's surface: its kind as an icon, a file by its path, a text by its first lines, a
 * skill or tool by its name; who added it and when; its size at the right (a tool has none, it counts towards
 * nothing); and a remove button, left out in a read-only chat. A file that could not be read says so in the
 * warning's tone, since the agent gets a note in its place.
 */
export function PinnedItemRow({
  item,
  sessionKey,
  readOnly,
  busy,
  isNew,
  onRemove,
}: {
  item: PinnedItem;
  sessionKey: string;
  readOnly: boolean;
  busy: boolean;
  /** The item was just added here: it fades in, and only it (ui-design, animate only what is new). */
  isNew: boolean;
  onRemove: (item: PinnedItem) => void;
}) {
  const Icon = KIND_ICON[item.kind];
  const name = itemName(item);
  const showSize = item.bytes !== null && !item.unreadable;
  return (
    <li
      data-pinned-item={item.id}
      data-pinned-kind={item.kind}
      className={cn(
        "flex min-w-0 items-start gap-3 px-5 py-3",
        isNew && "animate-in fade-in-0 zoom-in-95 duration-200 motion-reduce:animate-none",
      )}
    >
      <Icon aria-label={KIND_LABEL[item.kind]} role="img" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        {item.kind === "text" ? (
          <p className="line-clamp-2 whitespace-pre-line break-words text-sm leading-5 text-foreground">{item.value}</p>
        ) : (
          <p className="break-all text-sm font-medium leading-5 text-foreground">{item.value}</p>
        )}
        <p className="text-xs leading-[18px] text-muted-foreground">{addedText(item, sessionKey)}</p>
        {item.unreadable ? (
          <p className="text-xs leading-[18px] text-[hsl(var(--status-warn))]">{unreadableText(item.unreadable)}</p>
        ) : null}
      </div>
      {showSize ? (
        <span data-pinned-size className="mt-0.5 shrink-0 text-xs tabular-nums leading-[18px] text-muted-foreground">
          {sizeText(item.bytes ?? 0)}
        </span>
      ) : null}
      {readOnly ? null : (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          // Not `disabled` while a change is in flight: focus stays on the button, and it greys with the muted tone.
          aria-disabled={busy || undefined}
          aria-label={`Remove ${name}`}
          title="Remove"
          onClick={() => {
            if (!busy) onRemove(item);
          }}
          className="relative -my-1.5 -mr-2 h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted-foreground"
        >
          <span aria-hidden className={cn(TOUCH_REACH, "-inset-1.5")} />
          <X aria-hidden className="h-4 w-4" />
        </Button>
      )}
    </li>
  );
}
